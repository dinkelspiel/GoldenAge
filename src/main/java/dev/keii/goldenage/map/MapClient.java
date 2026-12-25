package dev.keii.goldenage.map;

import dev.keii.goldenage.utils.Logger;

import java.io.IOException;
import java.net.URI;
import java.util.List;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/**
 * The connection to the site, on its own threads. The main thread only ever calls {@link #publish} and
 * {@link #stop}, neither of which does any network work.
 */
final class MapClient implements Runnable {
    private static final long MIN_SEND_GAP_MILLIS = 250;
    private static final long HEARTBEAT_MILLIS = 9500;
    /** The site pings every 20 seconds */
    private static final int SILENCE_MILLIS = 45000;
    private static final long MIN_DELAY_MILLIS = 1000;
    private static final long MAX_DELAY_MILLIS = 30000;
    private static final long REFUSED_DELAY_MILLIS = 5 * 60 * 1000;
    private static final int REFUSED = 4401;
    private static final int REPLACED = 4409;
    private static final Pattern TYPE = Pattern.compile("\"type\"\\s*:\\s*\"([^\"]*)\"");
    private static final Pattern MESSAGE = Pattern.compile("\"message\"\\s*:\\s*\"((?:[^\"\\\\]|\\\\.)*)\"");

    private final URI uri;
    private final String hello;
    private final Logger logger;
    private final Thread thread;

    /** Guards the fields below it */
    private final Object lock = new Object();
    /** Only the newest one is kept */
    private List<MapPlayer> latest;
    private byte[] pendingPong;
    private boolean dead;
    private int closeCode;

    private volatile boolean stopped;
    private volatile WebSocket socket;
    /** So that an outage is logged once, not at every attempt. Network thread only. */
    private boolean reportedOutage;
    private boolean reportedRefusal;
    private long delayMillis = MIN_DELAY_MILLIS;

    MapClient(URI uri, int serverId, String serverSecret, Logger logger) {
        this.uri = uri;
        this.logger = logger;
        StringBuilder json = new StringBuilder("{\"type\":\"hello\",\"protocol\":1,\"serverId\":").append(serverId)
                .append(",\"serverSecret\":");
        MapPlayer.quote(json, serverSecret);
        this.hello = json.append('}').toString();
        this.thread = new Thread(this, "GoldenAge-Map");
        this.thread.setDaemon(true);
    }

    void start() {
        thread.start();
    }

    void publish(List<MapPlayer> players) {
        synchronized (lock) {
            latest = players;
            lock.notifyAll();
        }
    }

    void stop() {
        synchronized (lock) {
            stopped = true;
            lock.notifyAll();
        }
        // The network thread says goodbye by itself; this is for when it is stuck connecting or writing
        Thread reaper = new Thread(() -> {
            try {
                thread.join(500);
            } catch (InterruptedException ignored) {
                // Abort straight away
            }
            WebSocket current = socket;
            if (current != null)
                current.abort();
            thread.interrupt();
        }, "GoldenAge-Map-stop");
        reaper.setDaemon(true);
        reaper.start();
    }

    @Override
    public void run() {
        while (!stopped) {
            long wait;
            try {
                wait = connectOnce();
            } catch (RuntimeException e) {
                logger.severe("Map connection failed: " + e);
                wait = MAX_DELAY_MILLIS;
            }
            pause(wait);
        }
    }

    /** Runs one connection to its end and returns how long to wait before the next */
    private long connectOnce() {
        WebSocket ws = new WebSocket(uri);
        socket = ws;
        synchronized (lock) {
            dead = false;
            closeCode = 0;
            pendingPong = null;
        }
        boolean welcomed = false;
        String reason = null;
        String siteError = null;
        int code = 0;
        try {
            if (stopped)
                return 0;
            ws.connect();
            if (stopped)
                return 0;
            ws.sendText(hello);

            while (!welcomed) {
                WebSocket.Frame frame = ws.read();
                if (frame.opcode == WebSocket.PING) {
                    ws.send(WebSocket.PONG, frame.payload);
                } else if (frame.opcode == WebSocket.CLOSE) {
                    code = frame.closeCode();
                    break;
                } else if (frame.opcode == WebSocket.TEXT) {
                    String type = find(TYPE, frame.text());
                    if ("welcome".equals(type))
                        welcomed = true;
                    else if ("error".equals(type))
                        siteError = find(MESSAGE, frame.text());
                }
            }

            if (welcomed) {
                logger.info("Map connected to " + uri);
                reportedOutage = false;
                reportedRefusal = false;
                delayMillis = MIN_DELAY_MILLIS;
                code = session(ws);
            }
        } catch (IOException e) {
            reason = e.getMessage() != null ? e.getMessage() : e.getClass().getSimpleName();
        } finally {
            ws.abort();
        }

        if (stopped)
            return 0;

        if (code == REFUSED) {
            // Once is enough: servers that aren't the map's keep the default settings and end up here too
            if (!reportedRefusal)
                logger.severe("The site refused the map connection (4401" + (siteError != null ? ": " + siteError : "")
                    + "). Check statistics.serverId and statistics.serverSecret, and that this is the map's server."
                    + " Trying again every 5 minutes.");
            reportedRefusal = true;
            reportedOutage = true;
            return REFUSED_DELAY_MILLIS;
        }
        if (code == REPLACED) {
            logger.warning("The site replaced the map connection with another one using the same serverId."
                    + " Trying again in 30 seconds.");
            return MAX_DELAY_MILLIS;
        }
        if (!reportedOutage) {
            String why = code != 0 ? "closed with code " + code : reason != null ? reason : "the connection dropped";
            if (siteError != null)
                why += ": " + siteError;
            logger.warning((welcomed ? "Map connection lost (" : "Map cannot connect to " + uri + " (") + why
                    + "). Retrying in the background.");
            reportedOutage = true;
        }
        long wait = delayMillis;
        delayMillis = Math.min(delayMillis * 2, MAX_DELAY_MILLIS);
        return wait;
    }

    /** Sends until the connection ends. Returns the close code, or 0 if there was none. */
    private int session(WebSocket ws) throws IOException {
        ws.setReadTimeout(SILENCE_MILLIS);
        Thread reader = new Thread(() -> read(ws), "GoldenAge-Map-read");
        reader.setDaemon(true);
        reader.start();

        IOException failure = null;
        try {
            send(ws);
        } catch (IOException e) {
            failure = e;
        }
        if (stopped) {
            try {
                ws.sendClose(1000);
            } catch (IOException ignored) {
                // Leaving anyway
            }
        } else if (failure != null) {
            // A close frame explaining the failed write may still be on its way in
            join(reader, 1000);
        }
        ws.abort();
        join(reader, 1000);

        synchronized (lock) {
            if (closeCode == 0 && failure != null)
                throw failure;
            return closeCode;
        }
    }

    private void send(WebSocket ws) throws IOException {
        String sent = null;
        long sentAt = 0;
        List<MapPlayer> seen = null;
        String message = null;
        while (true) {
            byte[] pong;
            boolean sendMessage = false;
            synchronized (lock) {
                while (true) {
                    if (stopped || dead)
                        return;
                    if (latest != seen) {
                        seen = latest;
                        message = MapPlayer.toMessage(seen);
                    }
                    pong = pendingPong;
                    pendingPong = null;

                    long idle = System.currentTimeMillis() - sentAt;
                    boolean changed = message != null && !message.equals(sent);
                    long due = changed ? MIN_SEND_GAP_MILLIS : HEARTBEAT_MILLIS;
                    sendMessage = message != null && idle >= due;
                    if (sendMessage || pong != null)
                        break;
                    try {
                        lock.wait(message == null ? HEARTBEAT_MILLIS : Math.max(1, due - idle));
                    } catch (InterruptedException e) {
                        return;
                    }
                }
            }
            if (pong != null)
                ws.send(WebSocket.PONG, pong);
            if (sendMessage) {
                ws.sendText(message);
                sent = message;
                sentAt = System.currentTimeMillis();
            }
        }
    }

    /** Never writes, so that a stuck write can't stop the read timeout from noticing */
    private void read(WebSocket ws) {
        try {
            while (true) {
                WebSocket.Frame frame = ws.read();
                synchronized (lock) {
                    if (frame.opcode == WebSocket.PING) {
                        pendingPong = frame.payload;
                        lock.notifyAll();
                    } else if (frame.opcode == WebSocket.CLOSE) {
                        closeCode = frame.closeCode();
                        break;
                    }
                }
            }
        } catch (IOException ignored) {
            // The connection is over, however it ended
        }
        synchronized (lock) {
            dead = true;
            lock.notifyAll();
        }
        ws.abort();
    }

    private void pause(long millis) {
        long end = System.currentTimeMillis() + millis;
        synchronized (lock) {
            while (!stopped) {
                long left = end - System.currentTimeMillis();
                if (left <= 0)
                    return;
                try {
                    lock.wait(left);
                } catch (InterruptedException e) {
                    return;
                }
            }
        }
    }

    private static void join(Thread thread, long millis) {
        try {
            thread.join(millis);
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
        }
    }

    private static String find(Pattern pattern, String json) {
        Matcher matcher = pattern.matcher(json);
        return matcher.find() ? matcher.group(1) : null;
    }
}
