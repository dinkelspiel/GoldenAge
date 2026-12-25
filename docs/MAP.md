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

## HTTP API

| Path | |
|---|---|
| `GET /map` | the page |
| `GET /api/map` | JSON: worlds (`id`, `name`, `state`: `loading`, `ready`, `empty` or `error`, `progress`, bounds, spawn, `cut` height), whether textures exist |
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
next start rebuilds them and everything above them. A world folder that is missing or has no regions is an `error` or `empty`
state and never deletes tiles.

## Drawing

- **Workers** fetch, decode and mesh. Faces with equal texture, light and occlusion are merged. Vertices are 12 bytes
  with a shared index buffer; one draw call per tile for solid and cut-out, one for water.
- **Coarse levels.** A picked column stands beside columns it never touched, so its sides are mostly hidden
  cells. From level 1 they are drawn as solid, in the colour of the block above, not black. From level 2 a side is
  one face per material without occlusion per block, and plants are left out.
- **Choosing levels.** A quadtree over the manifest. A tile splits when its cells are wider than about 3 CSS
  pixels; the canvas resolution is capped. A tile is replaced only when everything that replaces it is loaded, in both directions. Level 5
  always stays loaded. Other meshes live in a least recently used cache with a byte budget; a tile that is on
  screen is never dropped, instead the threshold rises when the budget is too small.
- **Cracks.** Neighbours at different levels have different heights along the shared edge. On its four borders every tile
  gives each opaque or hidden cell a face, down to y=0: the normal one where the neighbour is lit air, otherwise
  a plain wall. Between equal neighbours the walls are inside the ground and never seen. The same walls make the cut
  edge where the world, or a chunk, ends.
- **Textures** are a texture array with one layer per atlas tile: no bleeding, tiles that repeat across merged
  faces, and mipmaps that end in the average colour, which is what coarse levels show.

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

A tile entry with only three numbers means that the tile is gone. `online` is false while no plugin is connected; the list is then empty. The first `players` message comes
right after connecting. After a reconnect the browser fetches the manifest again, since it may have missed changes.
