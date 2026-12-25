package dev.keii.goldenage.map;

import dev.keii.goldenage.GoldenAge;
import dev.keii.goldenage.dao.MapHiddenDao;
import dev.keii.goldenage.utils.DatabaseUtility;
import org.bukkit.entity.Player;

import java.nio.charset.StandardCharsets;
import java.util.HashMap;
import java.util.HashSet;
import java.util.Map;
import java.util.Set;
import java.util.UUID;

/**
 * Who has hidden themselves, kept in memory. Main thread only.
 * <p>
 * The choice is stored under the player's UUID. In offline mode Poseidon hands out the Mojang UUID when
 * it can look one up and a name based one when it can't, so the same player could come back under another
 * UUID. The name based one is therefore stored as well, and either of them hides.
 */
public class HiddenPlayers {
    private final MapHiddenDao dao;
    private final Map<UUID, Boolean> cache = new HashMap<>();
    /** Hides that could not be saved. They last until the plugin stops. */
    private final Set<UUID> unsaved = new HashSet<>();

    public HiddenPlayers(DatabaseUtility db) {
        this.dao = new MapHiddenDao(db);
    }

    public boolean isHidden(Player player) {
        Boolean hidden = cache.get(player.getUniqueId());
        return hidden != null ? hidden : load(player);
    }

    /** Reads the stored choice. If it can't be read, the player counts as hidden. */
    public boolean load(Player player) {
        UUID uuid = player.getUniqueId();
        boolean hidden;
        try {
            hidden = unsaved.contains(uuid) || dao.isHidden(uuid, offlineUuid(player));
        } catch (Exception e) {
            GoldenAge.getLogger().severe("Could not read the map setting of " + player.getName()
                    + ", treating them as hidden: " + e.getMessage());
            hidden = true;
        }
        cache.put(uuid, hidden);
        return hidden;
    }

    /** Returns false if the choice could not be saved. A failed hide still applies until restart. */
    public boolean setHidden(Player player, boolean hidden) {
        UUID uuid = player.getUniqueId();
        try {
            dao.setHidden(uuid, offlineUuid(player), hidden);
        } catch (Exception e) {
            GoldenAge.getLogger().severe("Could not save the map setting of " + player.getName() + ": " + e.getMessage());
            if (hidden) {
                unsaved.add(uuid);
                cache.put(uuid, true);
            }
            return false;
        }
        unsaved.remove(uuid);
        cache.put(uuid, hidden);
        return true;
    }

    private static UUID offlineUuid(Player player) {
        return UUID.nameUUIDFromBytes(("OfflinePlayer:" + player.getName()).getBytes(StandardCharsets.UTF_8));
    }
}
