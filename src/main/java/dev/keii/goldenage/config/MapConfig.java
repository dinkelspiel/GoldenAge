package dev.keii.goldenage.config;

import org.bukkit.util.config.Configuration;

/** Settings of the live map. Existing installs never get new keys, so every default lives here. */
public class MapConfig {
    private final Configuration configuration;

    public MapConfig(Configuration configuration) {
        this.configuration = configuration;
    }

    public boolean isEnabled() {
        return this.configuration.getBoolean("map.enabled", true);
    }

    /** Address of the site. Empty means the same as statistics.remote. */
    public String getRemote() {
        return this.configuration.getString("map.remote", "");
    }

    public int getIntervalTicks() {
        return Math.max(1, this.configuration.getInt("map.interval-ticks", 5));
    }
}
