Build a 3D map page for the Pack.png SMP website. It is a three.js render of the server's real Minecraft beta 1.7.3 world that opens with the whole world in view, sharpens as you move closer until you see the native blocks, and shows live where players are. It is for the players and for people curious about the famous pack.png seed, so it should look and feel like Minecraft beta, and still run smoothly on an ordinary laptop.

Today the site is one page, `web/static/index.html`, served by a small Go app in `web/`. The Bukkit plugin in `src/` posts a player count to it once an hour. Nothing reads the world yet.

Be ambitious about the result: every beta block in its proper shape, plus loading, empty, error and reconnecting states, touch controls and keyboard controls. You may restructure `web/main.go` where the new code needs it. Leave the home page as it is, apart from a link to the map.

<decisions>
1. The map is a new page at `/map` on the Go site, in the same visual style as the home page: dark, green accent, same font. The world fills the screen and the interface floats on top.
2. The Go app reads the world straight from the server's region files on disk. The world folder is a read-only volume in `web/docker-compose.yml`, with its path set by environment variable. No world data goes into MySQL. Derived data such as LOD tiles may be cached on disk in a separate volume that is safe to delete.
3. The browser gets the world from the Go API, not as raw region files.
4. LOD: the camera starts where the entire world is visible. Detail follows the distance to the camera, in steps, down to one-to-one blocks nearby. Swapping levels leaves no holes or visible cracks, and far-away detail is unloaded again.
5. Only the surface is public. Visitors must not be able to find buried ores, chests or bases, so the server removes that data before sending; hiding it in the browser is not enough, because the API can be read directly. The rule, for both worlds:
   - A block may be sent only if one of its faces touches a non-opaque block with sky light above 0. This keeps buildings, overhangs and cave mouths. A chest that daylight reaches may be shown.
   - Slabs, stairs and farmland always store sky light 0; use the brightest neighbour's light for them, or the blocks beside them go missing.
   - Water takes 3 light per block, so the stored light ends at the fifth block down. The floor and sides of water that is open to the sky are sent at any depth, because the water is translucent.
   - A face towards a chunk that doesn't exist doesn't count as exposed.
   - Coarser LODs are made only from blocks that may be sent, so nothing leaks through merging.
6. Overworld and nether, with a switch between them. The nether stores no sky light and has a solid bedrock roof. Cut the roof away at a height you choose by looking at the result, calculate sky light as if the sky began there, and apply the rule from 5.
7. It looks like beta: original textures, ambient occlusion in the corners as with smooth lighting, darker side and bottom faces, translucent water, cut-out leaves and plants, and a skybox with beta's blue sky, square sun and flat clouds. The nether gets its own dark red surroundings. Always daytime. Fog may not hide the world in the opening view. Chunks don't store biomes, so one fixed grass and leaf tint is fine.
8. Textures come from the original beta 1.7.3 client jar, through a path set by environment variable. This repository is public and the files belong to Mojang, so none of them are committed. Without the jar the map still works, with plain block colours.
9. The websocket server lives in the Go app. The plugin connects out to it and identifies itself with the `serverId` and `serverSecret` it already has for statistics, sent in a header or a first message so that they stay out of access logs. Browsers connect to a separate, receive-only endpoint. The map belongs to one server id, set by environment variable with 1 as the default, and positions from any other server are refused.
10. Players appear with name, position and the direction they face, and move smoothly between updates. A list shows who is online; clicking a name flies the camera there. A player in the other world is listed with that world's name. That a visible player's position can give away an underground base is accepted; the hide command is for that.
11. Everyone is shown by default. A new in-game command lets players hide themselves from the map and show themselves again, and the choice survives a restart. The plugin never sends anything about a hidden player.
12. No chat, neither shown nor sent.
13. Alpine.js for all dynamic interface; three.js for the world only. The site has no build step and stays that way: pinned versions from a CDN, plain JavaScript modules served by the Go app. The latest versions on 2026-12-25 are three 0.188.0 and alpinejs 3.17.6.
14. The live server keeps writing to the world. New builds show up on the map within a few minutes of being saved, without restarting the site.
15. The plugin's websocket work, including reconnecting when the site is down, never blocks the server's main thread, while player data is read on the main thread because Bukkit requires it.

The rest is yours to decide, including the tile format, the number of LOD levels, where meshes are built and which libraries you use.
</decisions>

<project_facts>
Test material on this machine. Treat the originals as read-only and work on copies outside the repository:
- `~/Downloads/region` with `~/Downloads/level.dat` is a full overworld on the pack.png seed: 129 region files, 383 MB, 87,428 chunks, x from -296 to 150 and z from -375 to 121 in chunks (about 7,100 by 7,900 blocks). Spawn is 10, 64, -60. Use it for everything about speed and LOD.
- `~/Coding/b173server` is a small beta server (`run.sh`, offline mode, Project Poseidon) with an 808-chunk overworld and a 619-chunk nether in `world_nether/DIM-1/region`. It is the only nether available. I haven't tried starting it. It contains an old build of the plugin that failed to start.
- The client jar is `~/.local/share/PrismLauncher/libraries/com/mojang/minecraft/b1.7.3/minecraft-b1.7.3-client.jar`. Useful files in it: `terrain.png` (256x256 atlas), `terrain/sun.png`, `environment/clouds.png`, `mob/char.png`, `misc/water.png`.

World format: `.mcr` regions with zlib chunks. Each chunk is one flat 16x16x128 array, and the block index is `x*2048 + z*128 + y`, unlike modern formats. `Data`, `SkyLight` and `BlockLight` are nibble arrays in the same order. The server rewrites regions in place, so a read can catch a half-written chunk.

Plugin:
- The default Java here is 27, and the build fails on it with "cannot find symbol getLogger()", because the Lombok version is too old for it. `JAVA_HOME=/usr/lib/jvm/java-21-openjdk mvn -q package` passes. The code targets Java 8.
- With statistics enabled and the default `serverId: -1`, `StatisticsConfig.getServerId()` returns null and `GoldenAge.java:163` unboxes it, so the plugin crashes on a fresh install. Fix this as part of the work.
- `config.yml` is only written when it is missing. Existing installs never get new keys, so every new setting needs a default in code.
- The jar shades in the whole server API. Earlier versions died at startup on clashing or missing libraries (Jackson, SnakeYAML), so a passing build proves little; the plugin has to be seen running in the server.
- `Statistics.sendStatistics()` does its HTTP request on the main thread. Don't copy that pattern.

Web:
- `go build ./...` in `web/` passes. Neither the web app nor the plugin has tests.
- The Docker image has Go 1.23, while this machine has 1.27. `github.com/coder/websocket` v1.8.17 needs Go 1.26 and `github.com/gorilla/websocket` v1.5.3 needs 1.12, so check that each dependency works in the image.
- In `main.go`, CORS is added after the routes and therefore does nothing. Its origins also end in a slash, which no browser sends, so don't reuse that list for websocket origin checks.
- Only `/` is served as a static file. The home page calls its API at the absolute address `https://goldenage.keii.dev`; the map should use relative addresses so that it works locally.
- The port is fixed at 8080, which another project's container uses on this machine.
- `web/migrations/0001_init.sql` isn't applied automatically, and there is no code that creates servers. A local test needs a row in `users` and one in `servers`. `web/.env` doesn't exist yet; see `.env.example`.
- The live site sits behind nginx, whose configuration isn't in this repository.

Checking:
- Headless Chrome has no WebGL by default here. `google-chrome-stable --headless=new --use-angle=gl` uses the real GPU.
- No beta client can be scripted here, but the server runs in offline mode, so a small script speaking protocol 14 can log in and walk around as a test player.
</project_facts>

<delegation>
You keep the world reader, the surface filter, the LOD and tile format, and the renderer, because each depends on what the last one taught you. Use the Agent tool for these, with `model` and `effort` as given:

| Work | Model, effort | Why |
|---|---|---|
| Attack the tile, LOD and surface-filter design before the renderer is built on it: cracks between levels, memory and download size on the big world, buried blocks leaking through low LODs or metadata, chunks changing on disk | `fable`, high, read-only | Everything else rests on it, and you will have stopped seeing its gaps |
| The plugin side: websocket client, hide command with its storage, the `serverId` crash, and the protocol 14 test player | `sonnet`, medium | Well defined once the message format is written down, and it only touches `src/`, `pom.xml` and a test script |
| Compare the finished diff with this file | `opus`, high, read-only | Fresh eyes on what is missing |

Give each agent the goal, this file, the files it may change, how to prove the result and what to send back. Tell the Sonnet agent to finish the whole task before replying, to choose the sensible option where a detail is unclear, and to report what it assumed or didn't test. Check a reviewer's finding in the code before you act on it.
</delegation>

<order_of_work>
1. Write the tile format, the LOD scheme and the websocket messages to `docs/MAP.md`. Have the design attacked, then settle it.
2. Start the plugin agent. Meanwhile build the reader, filter and API with tests, then the renderer.
3. Join the two on a copy of the beta server with the test player.
4. Measure on the big world, review, fix, and bring `docs/MAP.md` up to date with what running it requires: volumes, environment variables, and the nginx settings for websockets.
</order_of_work>

<done_when>
Show the command and its output, or a screenshot you opened, for each.
1. `go test ./...` in `web/` and the Java 21 plugin build pass. The Go tests cover a chunk, a damaged chunk and every part of the rule in decision 5, in both worlds. They use chunks built in the test, because real ones contain players' buried ores and this repository is public.
2. A script reads every tile at every LOD of the big world through the API and compares it with the region files: no block that breaks the rule in decision 5 is sent, and at full detail no block that the rule allows is missing, including deep sea floor. The same for the small server's nether.
3. Screenshots of the big world, at 1440x900 and 390x844: the opening view with the entire world in frame, a middle distance, and close up with native blocks, textures and ambient occlusion. One more each for the nether, the sky with sun and clouds, and the map without the client jar.
4. A recorded flight from the opening view down to the ground on the big world: frame rate, browser memory, data downloaded and time until the first full view. The target is 60 frames per second on this machine at 1440x900, with memory that levels off over several minutes of flying across the world. Show also how long the first start takes without a cache.
5. With the new plugin running in a copy of the beta server, the test player appears on the map and moves. After the hide command the player is gone from both the page and the raw websocket messages, still so after a server restart. A connection with a wrong secret or another server id is refused. The plugin also starts with `serverId: -1`. Restarting the site makes the plugin and the page reconnect by themselves.
6. A block changed in the copied world appears on the map without restarting the site.
7. A browser script moves the camera by keyboard and by touch, and flies to a player by clicking the name. Screenshots show the loading, empty-world, error and reconnecting states, and a player listed as being in the other world.
8. The `web` image builds with docker compose, and the map works from that container with MySQL, on a free host port, with the world mounted read-only.
Close with a message that goes through these eight with the evidence from the final code.
</done_when>

Work on a new branch and commit as you go. Carry on without waiting for me; copies of the worlds, local servers, containers for this project, dependencies and temporary databases need no approval. Stop only the processes you started, because other projects have containers running here. Ask before you push, deploy, touch the live server or site, or change the original worlds.
