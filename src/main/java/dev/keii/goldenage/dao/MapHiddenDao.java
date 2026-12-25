package dev.keii.goldenage.dao;

import dev.keii.goldenage.utils.DatabaseUtility;

import java.sql.PreparedStatement;
import java.sql.ResultSet;
import java.sql.SQLException;
import java.util.UUID;

/** A row means "hidden". Errors are thrown, not swallowed: the caller has to fail closed. */
public class MapHiddenDao {
    private final DatabaseUtility db;

    public MapHiddenDao(DatabaseUtility db) {
        this.db = db;
    }

    public boolean isHidden(UUID uuid, UUID alias) throws SQLException {
        try (PreparedStatement stmt = db.getConnection().prepareStatement("SELECT 1 FROM map_hidden WHERE uuid = ? OR uuid = ? LIMIT 1")) {
            stmt.setString(1, uuid.toString());
            stmt.setString(2, alias.toString());
            try (ResultSet rs = stmt.executeQuery()) {
                return rs.next();
            }
        } finally {
            // The connection has auto commit off; don't keep a read transaction open
            db.getConnection().commit();
        }
    }

    public void setHidden(UUID uuid, UUID alias, boolean hidden) throws SQLException {
        String sql = hidden
                ? "INSERT OR REPLACE INTO map_hidden(uuid) VALUES(?)"
                : "DELETE FROM map_hidden WHERE uuid = ?";
        try (PreparedStatement stmt = db.getConnection().prepareStatement(sql)) {
            for (UUID id : new UUID[]{uuid, alias}) {
                stmt.setString(1, id.toString());
                stmt.executeUpdate();
            }
            db.getConnection().commit();
        } catch (SQLException e) {
            db.getConnection().rollback();
            throw e;
        }
    }
}
