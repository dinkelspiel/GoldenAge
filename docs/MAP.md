# World map

`/map` shows the server's beta 1.7.3 worlds in 3D, with live players. The brief is
[prompts/world-map.md](prompts/world-map.md); this file is how it works and how to run it.

```
region files --(read only)--> Go: reader > surface filter > tiles, 6 levels > disk cache
                                                                   |  HTTP, gzip
Bukkit plugin --(websocket)--> Go: player hub --(websocket)--> browser: workers mesh, three.js draws
```

## Surface filter

Works on whole columns of 128 cells. Everything the browser gets passes through it.

1. **Block classes.** A block is *opaque* if it is a full cube that stops light (table in
   `worldmap/blocks.go`, checked against the server jar). Leaves, water, ice, glass, slabs, stairs,
   farmland, lava, fences, plants and so on are non-opaque.
2. **Effective light** of a non-opaque cell (air included), 0 for opaque cells:
   - the stored sky light;
   - at least 1 for water with only non-opaque, light-passing cells above it up to the sky ("open
     water"). An opaque block, slab, stair, farmland or lava above ends that;
   - slabs, stairs and farmland: the highest light among their six neighbours, in one pass over the two
     rules above. Not recursive, or light would travel along a slab floor into a dark tunnel.
3. **A block is sent** if one of its six neighbours is non-opaque with effective light above 0. A
   neighbour in a chunk that doesn't exist, or below y=0, doesn't count. Above y=127 is open sky.
4. **Nether.** Every cell at or above the cut height becomes air with light 15. Below it sky light is
   calculated as beta does: 15 straight down until something dims it, then spreading with
   `max(1, opacity)` lost per step. Then rules 1 to 3.

Cells that aren't sent all become the same value, *hidden*, whether they are stone, ore, a chest or a
dark cave. Lit air is sent with its light level. The browser can therefore work out faces, ambient
occlusion and cave darkness without being told anything about what is hidden: next to lit air, a hidden
cell can only be unlit space, and is drawn black.

Not sent: block light (a torch in a base would shine through), tile entities (chest contents, sign
text), modification times, the seed.

## Tiles

A tile is 64x64 cells. A cell at level L is 2^L blocks wide in x and z, but **always one block high**:

| Level | Cell | Tile |
|---|---|---|
| 0 | 1 block | 64 blocks |
| 1 | 2 | 128 |
| ... | | |
| 5 | 32 | 2048 |

Level 5 covers the 7,100 by 7,900 world with about 20 tiles.

**Coarser levels pick, they don't mix.** Each cell of level L+1 is one of its four child columns, whole:
the one nearest the middle, which means the far corner child for odd levels and the near corner child for
even ones. If that one is void another is used, so a cell is void only if all four are and no part of the world
disappears. Picking by height instead turns the world to forest with distance, because every step prefers
treetops. So every coarse column is an unchanged copy of a filtered column inside its
footprint: nothing can leak through merging, and heights stay exact.

**Border.** A tile carries one extra column on every side (66x66), from its neighbours at the same level,
so it can be meshed on its own.

**Format**, little endian, gzip as `Content-Encoding`:

```
u8  format version (1)
u8  level
i16 tile x, i16 tile z
u8  counts[66*66]      runs in each column, x major, x and z from -1 to 64
u8  lengths[runs]      cells in each run, from y=0 up; a column sums to 128
u8  ids[runs]
u8  aux[runs]
```

| id | aux | meaning |
|---|---|---|
| 0 | 0 | hidden |
| 0 | 1-15 | lit air, the light |
| 0 | 255 | void: the chunk doesn't exist |
| 1-255 | metadata + 16 * light | block; light only for non-opaque blocks |

Metadata keeps only the bits that change the look. Leaves waiting for a decay check, or the age of a cactus,
would otherwise change hashes for nothing.

Tile numbers are 16 bits, so land more than two million blocks out is left away.

## HTTP API

| Path | |
|---|---|
| `GET /map` | the page |
| `GET /api/map` | JSON: worlds (`id`, `name`, `state`: `loading`, `ready`, `empty` or `error`, `progress`, `cut` height), whether textures exist |
| `GET /api/map/worlds/{world}/manifest` | binary, gzip: every tile that exists: `u8 version, u32 count`, then per tile `u8 level, i16 x, i16 z, u8 minY, u8 maxY, u32 hash` |
| `GET /api/map/worlds/{world}/tiles/{level}/{x}/{z}?v={hash}` | a tile; cached for ever when `v` is the current hash, else not cached |
| `GET /api/map/textures/{terrain,sun,clouds,char}.png` | out of the client jar, 404 without it |

The hash is the CRC-32 of the filtered tile content. A change underground doesn't alter it, and a tile whose hash is unchanged
is never rewritten, so the manifest can't show where somebody is digging. For the same reason no response carries a
`Last-Modified`. The server takes the hash from the end of the gzip file it is about to send, so a tile
can't be cached for ever under the wrong hash.

## Cache and changes

Tiles are files in the cache directory: `{world}/{level}/{x}.{z}.gz`, written as a temporary file and renamed. An index
holds, per region, size and mtime and, per chunk, a CRC of the compressed payload and a hash of
`Blocks`, `Data` and `SkyLight`. It has a key of format version, filter version and cut height; with a different key
the old tiles are deleted before anything is served, since the change may be a fix for a leak.

**First start.** The payload CRCs of all regions are recorded, then one worker per CPU (`MAP_WORKERS`) takes a region each,
walking rows of tiles and keeping only the chunks in use. Level L+1 is built from the files of level L.

**Changes.** Every 30 seconds the regions' size and mtime are compared. A changed region is read whole and
its payload CRCs compared, so two saves in one second aren't missed. Chunks with animals are saved all the time with the same
blocks, so a chunk counts as changed only if the content hash differs. A chunk must inflate (zlib has
a checksum), parse, and carry the right coordinates; otherwise the old tiles stay and it is tried
again at the next poll. Then the level 0 tiles within one chunk (two in the nether, because light travels)
are rebuilt, and only tiles whose hash changed go on to the levels above, including neighbours that carry them in their
border, and to the browsers.

**When things go wrong.** The tiles about to be replaced are listed in a journal first. If the process dies halfway, the
next start rebuilds them and everything above them. A world folder that is missing or has no regions never deletes
tiles: the old ones stay on show, and only without any is the state `error` or `empty`. Changed tiles are remembered until they have been
rebuilt, so an error at one poll only delays them.

## Drawing

Files in `web/static/map/assets`: `app.js` (interface, Alpine.js), `engine.js` (the loop), `terrain.js` (which tiles,
loading and forgetting), `mesher.js` (worker: tile to triangles), `blocks.js` (textures and classes of blocks),
`textures.js`, `sky.js`, `players.js`, `camera.js`. There is no build step.

- **Workers** fetch, decode and mesh. Faces with equal texture, light and occlusion are merged. Vertices are 12 bytes
  with a shared index buffer and go straight to the graphics card, without a copy in the page; one draw call per tile
  for solid and cut-out, one for water.
- **Light** is beta's: a fixed brightness for each side of a block, its curve for sky light, and for every corner the
  average of the four cells that meet there. The cells come from the tile, so nothing about light is sent extra.
- **Coarse levels.** A picked column stands beside columns it never touched, so its sides are mostly hidden
  cells. From level 1 they are drawn as solid, in the colour of the block above, not black. From level 2 a side is
  one face per material without occlusion per block. Plants, torches, rails and other small shapes are left out from level 1, and leaves are solid.
- **Choosing levels.** A quadtree over the manifest. A tile splits when its cells are wider than 3 CSS
  pixels, 4 on small screens; the canvas has at most 1.5 (small screens: 2) pixels per CSS pixel, and fewer when frames
  take too long. A tile is replaced only when everything that replaces it is loaded, in both directions. Level 5
  always stays loaded. Other meshes live in a least recently used cache of 320 MB, 128 MB on small screens, and leave it after a
  minute without use; a tile that is on screen is never dropped, instead the threshold rises when the budget is too small.
- **Cracks.** Neighbours at different levels have different heights along the shared edge. On its four borders every tile
  gives each opaque or hidden cell a face, down to y=0: the normal one where the neighbour is lit air, otherwise
  a plain wall. Between equal neighbours the walls are inside the ground and never seen. The same walls make the cut
  edge where the world, or a chunk, ends.
- **Textures** are a texture array with one layer per atlas tile: no bleeding, tiles that repeat across merged
  faces, and mipmaps that end in the average colour, which is what coarse levels show. Water, lava, fire and portals are
  made in code, as in beta. Without the client jar every tile is a plain colour with a simple outline.
- **Clouds and haze** fade away as the camera rises, so they never cover the world from above.

**The home page** shows a still picture of the world in its map tile. `preview.js` draws one frame of the view in the tile's link with the same
terrain and sky, copies it to a 2D canvas and gives the graphics memory and the workers back. It starts when the tile comes near the
screen. Without WebGL or a world that is ready, the tile is just the link.

**The overview** frames the largest piece of land only. A few chunks somebody visited 100,000 blocks away would otherwise make the rest a speck;
they are still drawn and can be reached.

The address of the page holds the view (`#world/x/y/z/yaw/pitch`), so a place can be shared as a link.

## Player messages

JSON text frames over websockets.

### Plugin: `/api/map/plugin`

The plugin connects and sends, as its first message within 10 seconds:

```json
{"type": "hello", "protocol": 1, "serverId": 1, "serverSecret": "..."}
```

The site answers `{"type": "welcome"}`, or `{"type": "error", "message": "..."}` and closes with code 4401
(wrong secret, or not the map's server id) or 4400 (malformed). A new connection for the same server
replaces the old one, which is closed with 4409.

Then the plugin sends the complete list of visible players: whenever something changed, at most 4 times
per second, and at least every 10 seconds even if nothing did:

```json
{"type": "players", "players": [
  {"name": "Notch", "world": "overworld", "x": 10.5, "y": 64.0, "z": -60.5, "yaw": 90.0, "pitch": 0.0},
  {"name": "jeb_", "world": "other"}
]}
```

- `world`: `overworld` for the server's main world, `nether` for its nether, `other` for any other world,
  without a position.
- `y` is the feet. `yaw` and `pitch` are Bukkit's: yaw 0 looks towards +z, 90 towards -x; pitch 90 is
  straight down.
- A hidden player is left out entirely: no name, no count.

The site sends a websocket ping every 20 seconds and drops a plugin that has been silent for 30.
Messages are at most 64 KB. The plugin reconnects with a delay growing from 1 to 30 seconds, forever; after 4401 it waits 5 minutes and logs why.

### Browser: `/api/map/live`

Receive only; anything a browser sends beyond control frames closes the connection.

```json
{"type": "players", "online": true, "players": [ ...as above ]}
{"type": "tiles", "world": "overworld", "tiles": [[level, x, z, minY, maxY, hash], [level, x, z], ...]}
{"type": "world", "world": "overworld", "state": "loading", "progress": 0.4}
```

A tile entry with only three numbers means that the tile is gone. `online` is false while no plugin is connected; the list is then empty. Right after connecting
come the state of every world and the first `players` message. After a reconnect the browser fetches the manifest again, since it may have missed changes.

## Running it

Copy `web/.env.example` to `web/.env`. Paths in it are on the host; `docker-compose.yml` mounts them read-only.

| In `.env` | |
|---|---|
| `MAP_WORLD_PATH` | the overworld's folder, the one with `region/` and `level.dat` in it |
| `MAP_NETHER_PATH` | the nether's folder with `region/`, on a Bukkit server `world_nether/DIM-1`. Unset: no nether |
| `MAP_CLIENT_JAR_PATH` | the beta 1.7.3 client jar. Unset: plain block colours. Mojang's files must not be committed or built into an image |
| `MAP_SERVER_ID` | the row in `servers` whose plugin may send players, 1 by default |
| `MAP_NETHER_CUT` | height at which the nether's roof is cut away, 64 by default |
| `MAP_POLL_SECONDS` | how often the region files are checked, 30 by default |
| `MAP_WORKERS` | threads for making tiles, one per CPU by default |
| `WEB_PORT`, `MYSQL_PORT` | ports on the host |

Then `docker compose up -d --build`. The volume `map` holds the tiles, 72 MB for the 383 MB world; deleting it is safe and
costs one first start. Outside Docker the app reads `MAP_WORLD_DIR`, `MAP_NETHER_DIR`, `MAP_CLIENT_JAR`,
`MAP_CACHE_DIR` and `PORT` instead of the paths and ports above.

The site must see the same files the game server writes. If the server runs on another machine, the world has to be synchronised to
this one; copying whole files and renaming them into place is best, but half-written files do no harm.

**The nether's cut** was chosen by looking at 52, 64, 76, 88 and 100. From 76 up nearly everything is a flat red lid; at 52 most of
what is built is gone and lava dominates. At 64 the caverns, soul sand and lava lakes are visible. The cut opens rooms that cross
it, so lowering it shows more of what people built. A new value makes the nether's tiles again at the next start.

**nginx.** Websockets need HTTP/1.1 and the upgrade headers, for both endpoints:

```nginx
location /api/map {   # no slash at the end, or nginx redirects /api/map itself
    proxy_pass http://127.0.0.1:8080;
    proxy_http_version 1.1;
    proxy_set_header Upgrade $http_upgrade;
    proxy_set_header Connection $connection_upgrade;
    proxy_set_header Host $host;
    proxy_read_timeout 75s;   # the site pings every 20 seconds
}
```

with this in the `http` block:

```nginx
map $http_upgrade $connection_upgrade {
    default upgrade;
    ""      "";
}
```

Tiles are already gzipped. HTTP/2 towards browsers helps, since the page loads a few hundred small files.

**The plugin** needs `statistics.serverId` and `statistics.serverSecret`, and sends to `statistics.remote` unless `map.remote` is set.
`map.enabled: false` turns it off. Installs without these keys get the defaults. Players use `/map`, `/map hide` and `/map show`.

## Checking it

| | |
|---|---|
| `go test ./...` in `web/` | reader, damaged chunks, the surface rule, changes, websockets; chunks are built in the tests |
| `tools/verify_map.py` | reads every tile of a running site and compares it with the region files. Needs numpy |
| `tools/testplayer.py` | a scripted player that joins an offline mode server |
