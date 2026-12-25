package dev.keii.goldenage.commands;

import dev.keii.goldenage.GoldenAge;
import dev.keii.goldenage.config.commands.MapMessagesConfig;
import dev.keii.goldenage.map.HiddenPlayers;
import dev.keii.goldenage.map.MapService;
import org.bukkit.command.Command;
import org.bukkit.command.CommandExecutor;
import org.bukkit.command.CommandSender;
import org.bukkit.entity.Player;

public class MapCommand implements CommandExecutor {
    private final GoldenAge plugin;
    private final HiddenPlayers hiddenPlayers;
    private final MapService mapService;

    public MapCommand(GoldenAge plugin, HiddenPlayers hiddenPlayers, MapService mapService) {
        this.plugin = plugin;
        this.hiddenPlayers = hiddenPlayers;
        this.mapService = mapService;
    }

    @Override
    public boolean onCommand(CommandSender sender, Command command, String label, String[] args) {
        MapMessagesConfig messages = plugin.getConfig().getCommands().getMap();
        if (!(sender instanceof Player)) {
            sender.sendMessage(messages.getPlayersOnly());
            return true;
        }
        Player player = (Player) sender;

        if (args.length == 0) {
            // Read again, so that a failed read is not remembered for the rest of the visit
            boolean hidden = hiddenPlayers.load(player);
            mapService.update();
            player.sendMessage(hidden ? messages.getStatusHidden() : messages.getStatusShown());
            return true;
        }

        boolean hide = args[0].equalsIgnoreCase("hide");
        if (!hide && !args[0].equalsIgnoreCase("show")) {
            player.sendMessage(plugin.getConfig().getErrors().getInvalidArgument(args[0]));
            return false;
        }

        boolean saved = hiddenPlayers.setHidden(player, hide);
        // Send without waiting for the next tick of the schedule
        mapService.update();
        if (!saved)
            player.sendMessage(plugin.getConfig().getErrors().getInternalServerError());
        else
            player.sendMessage(hide ? messages.getNowHidden() : messages.getNowShown());
        return true;
    }
}
