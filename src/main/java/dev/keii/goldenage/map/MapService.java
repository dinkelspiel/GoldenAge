package dev.keii.goldenage.map;

import dev.keii.goldenage.GoldenAge;
import org.bukkit.Bukkit;
import org.bukkit.Location;
import org.bukkit.World;
import org.bukkit.entity.Player;
import org.bukkit.event.EventHandler;
import org.bukkit.event.Listener;
import org.bukkit.event.player.PlayerJoinEvent;

import java.net.URI;
import java.net.URISyntaxException;
import java.util.ArrayList;
import java.util.Collections;
import java.util.List;
import java.util.Locale;

/** Reads the players on the main thread and hands them to the connection. */
public class MapService implements Listener {
    private static final String PATH = "/api/map/plugin";

    private final GoldenAge plugin;
    private final HiddenPlayers hiddenPlayers;
    private MapClient client;
    private int taskId = -1;

    public MapService(GoldenAge plugin, HiddenPlayers hiddenPlayers) {
        this.plugin = plugin;
        this.hiddenPlayers = hiddenPlayers;
    }

    public void start() {
        plugin.getServer().getPluginManager().registerEvents(this, plugin);

        if (!plugin.getConfig().getMap().isEnabled())
            return;

        Integer serverId = plugin.getConfig().getStatistics().getServerId();
        String serverSecret = plugin.getConfig().getStatistics().getServerSecret();
        if (serverId == null || serverSecret == null) {
            GoldenAge.getLogger().info("Map is off: it needs statistics.serverId and statistics.serverSecret.");
            return;
        }

        String remote = plugin.getConfig().getMap().getRemote().trim();
        if (remote.isEmpty())
            remote = plugin.getConfig().getStatistics().getRemote().trim();
        URI uri = websocketUri(remote);
        if (uri == null) {
            GoldenAge.getLogger().severe("Map is off: \"" + remote + "\" is not an http, https, ws or wss address.");
            return;
        }

        client = new MapClient(uri, serverId, serverSecret, GoldenAge.getLogger());
        client.start();
        int interval = plugin.getConfig().getMap().getIntervalTicks();
        taskId = Bukkit.getScheduler().scheduleSyncRepeatingTask(plugin, this::update, 1, interval);
        GoldenAge.getLogger().info("Map has been enabled!");
    }

    public void stop() {
        if (taskId != -1) {
            Bukkit.getScheduler().cancelTask(taskId);
            taskId = -1;
        }
        if (client != null) {
            client.stop();
            client = null;
        }
    }

    @EventHandler
    public void onPlayerJoin(PlayerJoinEvent event) {
        hiddenPlayers.load(event.getPlayer());
    }

    /**
     * Takes a new snapshot. Main thread only. A player whose setting isn't in memory yet has it read here,
     * before they can be included, so nobody is sent before their choice is known.
     */
    public void update() {
        if (client == null)
            return;

        World overworld = null;
        World nether = null;
        for (World world : Bukkit.getWorlds()) {
            if (overworld == null && world.getEnvironment() == World.Environment.NORMAL)
                overworld = world;
            if (nether == null && world.getEnvironment() == World.Environment.NETHER)
                nether = world;
        }

        List<MapPlayer> players = new ArrayList<>();
        for (Player player : Bukkit.getOnlinePlayers()) {
            if (hiddenPlayers.isHidden(player))
                continue;
            Location location = player.getLocation();
            World world = location.getWorld();
            String id = world.equals(overworld) ? "overworld" : world.equals(nether) ? "nether" : null;
            players.add(id == null
                    ? MapPlayer.elsewhere(player.getName())
                    : MapPlayer.at(player.getName(), id, location.getX(), location.getY(), location.getZ(),
                    location.getYaw(), location.getPitch()));
        }
        client.publish(Collections.unmodifiableList(players));
    }

    static URI websocketUri(String remote) {
        try {
            URI uri = new URI(remote);
            if (uri.getScheme() == null || uri.getHost() == null)
                return null;
            String scheme = uri.getScheme().toLowerCase(Locale.ROOT);
            if (scheme.equals("http") || scheme.equals("ws"))
                scheme = "ws";
            else if (scheme.equals("https") || scheme.equals("wss"))
                scheme = "wss";
            else
                return null;
            String path = uri.getRawPath() == null ? "" : uri.getRawPath();
            while (path.endsWith("/"))
                path = path.substring(0, path.length() - 1);
            if (!path.endsWith(PATH))
                path += PATH;
            return new URI(scheme + "://" + uri.getRawAuthority() + path);
        } catch (URISyntaxException e) {
            return null;
        }
    }
}
