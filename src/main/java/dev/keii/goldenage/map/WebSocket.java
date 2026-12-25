package dev.keii.goldenage.map;

import javax.net.ssl.SSLParameters;
import javax.net.ssl.SSLSocket;
import javax.net.ssl.SSLSocketFactory;
import java.io.BufferedInputStream;
import java.io.ByteArrayOutputStream;
import java.io.DataInputStream;
import java.io.EOFException;
import java.io.IOException;
import java.io.OutputStream;
import java.net.InetAddress;
import java.net.InetSocketAddress;
import java.net.Socket;
import java.net.URI;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.security.SecureRandom;
import java.util.Base64;

/**
 * Just enough of RFC 6455 for a client that sends small text messages, so that nothing has to be shaded in.
 * Everything here blocks and belongs on a network thread; only {@link #abort()} may be called from elsewhere.
 * One thread may write while another reads.
 */
final class WebSocket {
    static final int TEXT = 1, BINARY = 2, CLOSE = 8, PING = 9, PONG = 10;

    private static final int TIMEOUT_MILLIS = 10000;
    private static final int MAX_INCOMING = 64 * 1024;
    private static final SecureRandom RANDOM = new SecureRandom();

    static final class Frame {
        final int opcode;
        final byte[] payload;

        Frame(int opcode, byte[] payload) {
            this.opcode = opcode;
            this.payload = payload;
        }

        String text() {
            return new String(payload, StandardCharsets.UTF_8);
        }

        /** Status of a close frame, 1005 if it carries none */
        int closeCode() {
            return payload.length < 2 ? 1005 : ((payload[0] & 0xff) << 8) | (payload[1] & 0xff);
        }
    }

    private final URI uri;
    private volatile Socket raw;
    private volatile boolean aborted;
    private Socket socket;
    private DataInputStream in;
    private OutputStream out;

    WebSocket(URI uri) {
        this.uri = uri;
    }

    void connect() throws IOException {
        boolean secure = uri.getScheme().equals("wss");
        String host = uri.getHost();
        if (host.startsWith("["))
            host = host.substring(1, host.length() - 1);
        int defaultPort = secure ? 443 : 80;
        int port = uri.getPort() == -1 ? defaultPort : uri.getPort();

        openTcp(host, port);
        raw.setTcpNoDelay(true);
        raw.setSoTimeout(TIMEOUT_MILLIS);

        socket = raw;
        if (secure) {
            SSLSocket ssl = (SSLSocket) ((SSLSocketFactory) SSLSocketFactory.getDefault()).createSocket(raw, host, port, true);
            SSLParameters parameters = ssl.getSSLParameters();
            // Without this the certificate's host name is not checked
            parameters.setEndpointIdentificationAlgorithm("HTTPS");
            ssl.setSSLParameters(parameters);
            ssl.startHandshake();
            socket = ssl;
        }
        in = new DataInputStream(new BufferedInputStream(socket.getInputStream()));
        out = socket.getOutputStream();
        upgrade(port == defaultPort ? uri.getHost() : uri.getHost() + ":" + port);
    }

    private void openTcp(String host, int port) throws IOException {
        IOException failure = null;
        for (InetAddress address : InetAddress.getAllByName(host)) {
            Socket attempt = new Socket();
            raw = attempt;
            if (aborted) {
                attempt.close();
                throw new IOException("aborted");
            }
            try {
                attempt.connect(new InetSocketAddress(address, port), TIMEOUT_MILLIS);
                return;
            } catch (IOException e) {
                attempt.close();
                failure = e;
            }
        }
        throw failure != null ? failure : new IOException("no address for " + host);
    }

    private void upgrade(String hostHeader) throws IOException {
        byte[] nonce = new byte[16];
        RANDOM.nextBytes(nonce);
        String key = Base64.getEncoder().encodeToString(nonce);
        String path = uri.getRawPath() == null || uri.getRawPath().isEmpty() ? "/" : uri.getRawPath();
        out.write(("GET " + path + " HTTP/1.1\r\n"
                + "Host: " + hostHeader + "\r\n"
                + "Upgrade: websocket\r\n"
                + "Connection: Upgrade\r\n"
                + "Sec-WebSocket-Key: " + key + "\r\n"
                + "Sec-WebSocket-Version: 13\r\n"
                + "User-Agent: GoldenAge\r\n\r\n").getBytes(StandardCharsets.US_ASCII));
        out.flush();

        String status = readLine();
        String[] parts = status.split(" ");
        if (parts.length < 2 || !parts[1].equals("101"))
            throw new IOException("the site answered \"" + status + "\"");

        String accept = null;
        long deadline = System.currentTimeMillis() + TIMEOUT_MILLIS;
        for (int lines = 0; ; lines++) {
            if (lines > 100 || System.currentTimeMillis() > deadline)
                throw new IOException("endless response headers");
            String line = readLine();
            if (line.isEmpty())
                break;
            int colon = line.indexOf(':');
            if (colon > 0 && line.substring(0, colon).trim().equalsIgnoreCase("Sec-WebSocket-Accept"))
                accept = line.substring(colon + 1).trim();
        }
        try {
            String expected = Base64.getEncoder().encodeToString(MessageDigest.getInstance("SHA-1")
                    .digest((key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").getBytes(StandardCharsets.US_ASCII)));
            if (!expected.equals(accept))
                throw new IOException("the site did not complete the websocket handshake");
        } catch (NoSuchAlgorithmException e) {
            throw new IOException(e);
        }
    }

    private String readLine() throws IOException {
        ByteArrayOutputStream line = new ByteArrayOutputStream();
        for (int b = in.read(); b != '\n'; b = in.read()) {
            if (b == -1)
                throw new EOFException("connection closed during the handshake");
            if (line.size() > 8192)
                throw new IOException("response header too long");
            if (b != '\r')
                line.write(b);
        }
        return new String(line.toByteArray(), StandardCharsets.ISO_8859_1);
    }

    /** How long a read may wait before the connection counts as dead */
    void setReadTimeout(int millis) throws IOException {
        raw.setSoTimeout(millis);
    }

    /** The next control frame or whole message */
    Frame read() throws IOException {
        ByteArrayOutputStream message = null;
        int messageOpcode = 0;
        while (true) {
            int first = in.readUnsignedByte();
            int second = in.readUnsignedByte();
            boolean fin = (first & 0x80) != 0;
            int opcode = first & 0x0f;
            long length = second & 0x7f;
            if (length == 126)
                length = in.readUnsignedShort();
            else if (length == 127)
                length = in.readLong();
            if ((second & 0x80) != 0 || length < 0 || length > MAX_INCOMING)
                throw new IOException("bad frame from the site");
            byte[] payload = new byte[(int) length];
            in.readFully(payload);

            if (opcode >= CLOSE)
                return new Frame(opcode, payload);
            if (opcode != 0) {
                messageOpcode = opcode;
                message = new ByteArrayOutputStream();
            }
            if (message == null || message.size() + payload.length > MAX_INCOMING)
                throw new IOException("bad message from the site");
            message.write(payload);
            if (fin)
                return new Frame(messageOpcode, message.toByteArray());
        }
    }

    void sendText(String text) throws IOException {
        send(TEXT, text.getBytes(StandardCharsets.UTF_8));
    }

    void sendClose(int code) throws IOException {
        send(CLOSE, new byte[]{(byte) (code >> 8), (byte) code});
    }

    synchronized void send(int opcode, byte[] payload) throws IOException {
        ByteArrayOutputStream frame = new ByteArrayOutputStream(payload.length + 14);
        frame.write(0x80 | opcode);
        if (payload.length < 126) {
            frame.write(0x80 | payload.length);
        } else if (payload.length < 65536) {
            frame.write(0x80 | 126);
            frame.write(payload.length >> 8);
            frame.write(payload.length);
        } else {
            frame.write(0x80 | 127);
            for (int shift = 56; shift >= 0; shift -= 8)
                frame.write((int) ((long) payload.length >> shift));
        }
        byte[] mask = new byte[4];
        RANDOM.nextBytes(mask);
        frame.write(mask);
        for (int i = 0; i < payload.length; i++)
            frame.write(payload[i] ^ mask[i & 3]);
        out.write(frame.toByteArray());
        out.flush();
    }

    /**
     * Drops the connection from any thread. It closes the plain socket underneath TLS, because closing a
     * TLS socket can wait for a write that is stuck; this also ends a connect, read or write in progress.
     */
    void abort() {
        aborted = true;
        Socket current = raw;
        if (current != null) {
            try {
                current.close();
            } catch (IOException ignored) {
                // Already gone
            }
        }
    }
}
