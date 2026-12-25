package dev.keii.goldenage.config.commands;

import org.bukkit.util.config.Configuration;

public class MapMessagesConfig {
    private final Configuration configuration;

    public MapMessagesConfig(Configuration configuration) {
        this.configuration = configuration;
    }

    public String getStatusShown() {
        return this.configuration.getString("commands.map.status-shown", "§eYou are shown on the map. Use /map hide to disappear.");
    }

    public String getStatusHidden() {
        return this.configuration.getString("commands.map.status-hidden", "§eYou are hidden from the map. Use /map show to appear.");
    }

    public String getNowShown() {
        return this.configuration.getString("commands.map.now-shown", "§eYou are now shown on the map.");
    }

    public String getNowHidden() {
        return this.configuration.getString("commands.map.now-hidden", "§eYou are now hidden from the map.");
    }

    public String getPlayersOnly() {
        return this.configuration.getString("commands.map.players-only", "§cOnly players can use this command.");
    }
}
