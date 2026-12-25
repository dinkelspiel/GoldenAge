package dev.keii.goldenage.map;

import java.nio.charset.StandardCharsets;
import java.util.List;

/** One visible player, as read on the main thread. Immutable, so the network thread may have it. */
public final class MapPlayer {
    /** Largest message the protocol allows */
    private static final int MAX_MESSAGE_BYTES = 64 * 1024;

    private final String name;
    private final String world;
    private final double x, y, z, yaw, pitch;
    private final boolean positioned;

    private MapPlayer(String name, String world, boolean positioned, double x, double y, double z, double yaw, double pitch) {
        this.name = name;
        this.world = world;
        this.positioned = positioned;
        this.x = x;
        this.y = y;
        this.z = z;
        this.yaw = yaw;
        this.pitch = pitch;
    }

    static MapPlayer at(String name, String world, double x, double y, double z, double yaw, double pitch) {
        return new MapPlayer(name, world, true, x, y, z, yaw, pitch);
    }

    static MapPlayer elsewhere(String name) {
        return new MapPlayer(name, "other", false, 0, 0, 0, 0, 0);
    }

    static String toMessage(List<MapPlayer> players) {
        StringBuilder json = new StringBuilder("{\"type\":\"players\",\"players\":[");
        int bytes = json.length() + 2;
        boolean first = true;
        for (MapPlayer player : players) {
            StringBuilder entry = new StringBuilder();
            player.append(entry);
            bytes += entry.toString().getBytes(StandardCharsets.UTF_8).length + 1;
            if (bytes > MAX_MESSAGE_BYTES)
                break;
            if (!first)
                json.append(',');
            json.append(entry);
            first = false;
        }
        return json.append("]}").toString();
    }

    private void append(StringBuilder json) {
        json.append("{\"name\":");
        quote(json, name);
        json.append(",\"world\":\"").append(world).append('"');
        if (positioned) {
            number(json, "x", x);
            number(json, "y", y);
            number(json, "z", z);
            number(json, "yaw", yaw);
            number(json, "pitch", pitch);
        }
        json.append('}');
    }

    /** Two decimals, so that jitter too small to see doesn't count as a change. */
    private static void number(StringBuilder json, String key, double value) {
        // JSON has no NaN or infinity, and a broken client can send them
        double rounded = Double.isNaN(value) || Double.isInfinite(value) ? 0 : Math.round(value * 100) / 100.0;
        json.append(",\"").append(key).append("\":").append(rounded);
    }

    static void quote(StringBuilder json, String value) {
        json.append('"');
        for (int i = 0; i < value.length(); i++) {
            char c = value.charAt(i);
            if (c == '"' || c == '\\')
                json.append('\\').append(c);
            else if (c < 0x20)
                json.append(String.format("\\u%04x", (int) c));
            else
                json.append(c);
        }
        json.append('"');
    }
}
