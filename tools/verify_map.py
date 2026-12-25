#!/usr/bin/env python3
"""Reads every map tile through the API and compares it with the region files.

    tools/verify_map.py http://localhost:8080 overworld path/to/world/region
    tools/verify_map.py http://localhost:8080 nether path/to/world_nether/DIM-1/region --cut 100

The rule for what may be public is written here a second time, on purpose, from docs/MAP.md and not from the Go code.
Level 0 must match exactly: nothing extra and nothing missing. Every column of a coarser level must be
the exact copy of a public level 0 column inside its footprint. Needs numpy.
"""
import argparse, gzip, json, multiprocessing as mp, os, re, struct, sys, tempfile, time, urllib.error, urllib.request, zlib
import numpy as np

HEIGHT, SPAN = 128, 66
VOID, HIDDEN = 255 << 8, 0

# What lets light through, and how much it takes. Everything else is an opaque cube.
OPACITY = np.full(256, 255, np.int16)
SEE_THROUGH = np.zeros(256, bool)
for cost, ids in {
    0: [0, 6, 20, 26, 27, 28, 29, 31, 32, 33, 34, 36, 37, 38, 39, 40, 50, 51, 52, 55, 59, 63, 64, 65, 66, 68, 69, 70, 71, 72,
        75, 76, 77, 78, 81, 83, 85, 90, 92, 93, 94, 96],
    1: [18, 30], 3: [8, 9, 79], 255: [10, 11, 44, 53, 60, 67]}.items():
    OPACITY[ids] = cost
    SEE_THROUGH[ids] = True
BORROWS = np.isin(np.arange(256), [44, 53, 60, 67])
META = np.full(256, 15, np.uint16)
META[[6, 18]] = 3
META[[1, 2, 3, 4, 5, 7, 12, 13, 51, 79, 81, 82, 83, 87, 88]] = 0
WEIGHTS = np.random.default_rng(7).integers(1, 2**63, HEIGHT, dtype=np.uint64) | np.uint64(1)


def nibbles(a):
    return np.stack([a & 15, a >> 4], 1).reshape(16, 16, HEIGHT)


def read_region(path, wanted):
    """Yields (x, z, blocks, metadata, sky light) for the chunks for which wanted(x, z)"""
    raw = open(path, 'rb').read()
    rx, rz = map(int, re.search(r'r\.(-?\d+)\.(-?\d+)\.mcr', path).groups())
    for i in range(1024):
        cx, cz = rx * 32 + i % 32, rz * 32 + i // 32
        sector = int.from_bytes(raw[i * 4:i * 4 + 3], 'big') * 4096
        if not sector or not wanted(cx, cz):
            continue
        length = int.from_bytes(raw[sector:sector + 4], 'big')
        nbt = zlib.decompress(raw[sector + 5:sector + 4 + length])
        def array(name):
            tag = b'\x07' + struct.pack('>H', len(name)) + name
            at = nbt.index(tag) + len(tag)
            return np.frombuffer(nbt, np.uint8, int.from_bytes(nbt[at:at + 4], 'big'), at + 4)
        yield cx, cz, array(b'Blocks').reshape(16, 16, HEIGHT), nibbles(array(b'Data')), nibbles(array(b'SkyLight'))


def brightest_neighbour(light, above=15):
    out = np.zeros_like(light)
    out[1:] = light[:-1]
    out[:-1] = np.maximum(out[:-1], light[1:])
    out[:, 1:] = np.maximum(out[:, 1:], light[:, :-1])
    out[:, :-1] = np.maximum(out[:, :-1], light[:, 1:])
    out[:, :, 1:] = np.maximum(out[:, :, 1:], light[:, :, :-1])
    out[:, :, :-1] = np.maximum(out[:, :, :-1], light[:, :, 1:])
    out[:, :, -1] = np.maximum(out[:, :, -1], above)
    return out


def expected(blocks, meta, sky, exists, cut):
    """What the API should say about every cell, as id + 256 * aux"""
    if cut:
        blocks, meta = blocks.copy(), meta.copy()
        blocks[:, :, cut:] = meta[:, :, cut:] = 0
        clear = np.minimum.accumulate((OPACITY[blocks] == 0)[:, :, ::-1], 2)[:, :, ::-1]
        light = np.where(clear & exists[:, :, None], 15, 0).astype(np.int16)
        cost = np.maximum(1, OPACITY[blocks])
        while True:
            spread = np.maximum(light, brightest_neighbour(light) - cost)
            spread[~exists] = 0
            if (spread == light).all():
                break
            light = spread
    else:
        light = np.where(SEE_THROUGH[blocks], sky, 0).astype(np.int16)
    under_sky = np.minimum.accumulate((OPACITY[blocks] < 255)[:, :, ::-1], 2)[:, :, ::-1]
    light[((blocks == 8) | (blocks == 9)) & under_sky & (light == 0)] = 1
    light = np.where(BORROWS[blocks], brightest_neighbour(light), light)
    public = (blocks != 0) & (brightest_neighbour(light) > 0)
    seen = blocks | ((meta & META[blocks]) | light.astype(np.uint16) << 4) << 8
    out = np.where(public, seen, np.where(blocks == 0, light.astype(np.uint16) << 8, HIDDEN)).astype(np.uint16)
    out[~exists] = VOID
    return out, public


def fetch(path):
    for attempt in range(5):
        try:
            with urllib.request.urlopen(urllib.request.Request(A.url + path, headers={'Accept-Encoding': 'gzip'})) as r:
                return gzip.decompress(r.read())
        except urllib.error.HTTPError:
            raise
        except OSError:
            time.sleep(0.2 * (attempt + 1))
    raise OSError(path)


def tile(level, x, z, hash):
    raw = fetch(f'/api/map/worlds/{A.world}/tiles/{level}/{x}/{z}?v={hash:08x}')
    assert zlib.crc32(raw) == hash, 'the tile does not have the hash in the manifest'
    assert struct.unpack('<BBhh', raw[:6]) == (1, level, x, z)
    counts = np.frombuffer(raw, np.uint8, SPAN * SPAN, 6)
    runs = int(counts.sum(dtype=np.int64))
    lengths, ids, aux = np.frombuffer(raw, np.uint8, 3 * runs, 6 + SPAN * SPAN).reshape(3, runs)
    assert len(raw) == 6 + SPAN * SPAN + 3 * runs, 'trailing data'
    return np.repeat(ids | aux.astype(np.uint16) << 8, lengths).reshape(SPAN, SPAN, HEIGHT)


def digest(cells):
    return (cells.astype(np.uint64) * WEIGHTS).sum(-1)


def check_region(region):
    ring = 2 if A.cut else 1
    x0, z0, size = region[0] * 32 - ring, region[1] * 32 - ring, 32 + 2 * ring
    blocks, meta, sky = (np.zeros((size * 16, size * 16, HEIGHT), t) for t in (np.uint8, np.uint16, np.uint8))
    exists = np.zeros((size * 16, size * 16), bool)
    for dx in (-1, 0, 1):
        for dz in (-1, 0, 1):
            path = REGIONS.get((region[0] + dx, region[1] + dz))
            for cx, cz, b, m, s in read_region(path, lambda x, z: 0 <= x - x0 < size and 0 <= z - z0 < size) if path else ():
                at = np.s_[(cx - x0) * 16:(cx - x0) * 16 + 16, (cz - z0) * 16:(cz - z0) * 16 + 16]
                blocks[at], meta[at], sky[at], exists[at] = b, m, s, True
    want, public = expected(blocks, meta, sky, exists, A.cut)
    result = dict(tiles=0, sent=0, buried=0, leaked=0, missing=0, wrong=0, deep=0, absent=0)
    grid = np.memmap(A.grid, np.uint64, 'r+', shape=A.shape)
    for tx in range(region[0] * 8, region[0] * 8 + 8):
        for tz in range(region[1] * 8, region[1] * 8 + 8):
            ox, oz = tx * 64 - x0 * 16, tz * 64 - z0 * 16
            at = np.s_[ox - 1:ox + 65, oz - 1:oz + 65]
            hash = MANIFEST.get((0, tx, tz))
            if hash is None:
                result['absent'] += int(exists[ox:ox + 64, oz:oz + 64].sum())
                continue
            got, exp, real, may = tile(0, tx, tz, hash), want[at], blocks[at], public[at]
            result['tiles'] += 1
            is_block, inner = (got & 255) != 0, np.s_[1:65, 1:65]
            result['sent'] += int(is_block[inner].sum())
            result['buried'] += int(((real != 0) & ~may)[inner].sum())
            result['leaked'] += int((is_block & ~may).sum())
            result['missing'] += int((may & ~is_block & ((exp & 255) != 0)).sum())
            result['wrong'] += int((got != exp).sum())
            # sea floor that only the open water rule makes public
            water = np.isin(real, (8, 9))
            floor = may[:, :, :-6] & (OPACITY[real[:, :, :-6]] == 255) & np.logical_and.reduce([water[:, :, i:i - 6 or None][:, :, :HEIGHT - 6] for i in range(1, 7)])
            result['deep'] += int((floor & is_block[:, :, :-6])[inner].sum())
            gx, gz = tx * 64 - A.origin[0], tz * 64 - A.origin[1]
            grid[gx:gx + 64, gz:gz + 64] = digest(exp[inner])
    return result


def check_coarse(key):
    level, x, z = key
    size = 1 << level
    got = digest(tile(level, x, z, MANIFEST[key]))
    grid = np.memmap(A.grid, np.uint64, 'r', shape=A.shape)
    void = digest(np.full(HEIGHT, VOID, np.uint16))
    # Every level 0 column below the tile, grouped by the coarse column that covers it. Outside the world is void.
    gx, gz = (x * 64 - 1) * size - A.origin[0], (z * 64 - 1) * size - A.origin[1]
    below = np.full((SPAN * size, SPAN * size), void, np.uint64)
    xs, zs = (slice(max(0, g), min(n, g + SPAN * size)) for g, n in zip((gx, gz), A.shape))
    if xs.start < xs.stop and zs.start < zs.stop:
        below[xs.start - gx:xs.stop - gx, zs.start - gz:zs.stop - gz] = grid[xs, zs]
    below = below.reshape(SPAN, size, SPAN, size).transpose(0, 2, 1, 3).reshape(SPAN, SPAN, -1)
    copied = (below == got[:, :, None]).any(-1)
    ground = (below != void).any(-1)
    return level, int((~copied).sum()), int((ground & (got == void)).sum())


if __name__ == '__main__':
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument('url'), p.add_argument('world'), p.add_argument('regions')
    p.add_argument('--cut', type=int, default=0)
    p.add_argument('--jobs', type=int, default=max(1, (os.cpu_count() or 2) // 2))
    A = p.parse_args()
    started = time.time()
    info = {w['id']: w for w in json.loads(urllib.request.urlopen(A.url + '/api/map').read())['worlds']}[A.world]
    assert info['state'] == 'ready' and info.get('cut', 0) == A.cut, info
    REGIONS = {tuple(map(int, m.groups())): os.path.join(A.regions, m.string)
               for m in (re.fullmatch(r'r\.(-?\d+)\.(-?\d+)\.mcr', f) for f in os.listdir(A.regions)) if m}
    raw = fetch(f'/api/map/worlds/{A.world}/manifest')
    entries = np.frombuffer(raw, np.dtype([('l', 'u1'), ('x', '<i2'), ('z', '<i2'), ('lo', 'u1'), ('hi', 'u1'), ('h', '<u4')]), offset=5)
    MANIFEST = {(int(e['l']), int(e['x']), int(e['z'])): int(e['h']) for e in entries}
    xs, zs = zip(*REGIONS)
    A.origin = (min(xs) * 512, min(zs) * 512)
    A.shape = ((max(xs) + 1) * 512 - A.origin[0], (max(zs) + 1) * 512 - A.origin[1])
    extra = [k for k in MANIFEST if k[0] == 0 and (k[1] // 8, k[2] // 8) not in REGIONS]
    with tempfile.NamedTemporaryFile(dir=os.environ.get('TMPDIR')) as f:
        A.grid = f.name
        np.memmap(A.grid, np.uint64, 'w+', shape=A.shape)[:] = digest(np.full(HEIGHT, VOID, np.uint16))
        with mp.get_context('fork').Pool(A.jobs) as pool:
            total = {}
            for r in pool.imap_unordered(check_region, sorted(REGIONS)):
                for k, v in r.items():
                    total[k] = total.get(k, 0) + v
            coarse = {}
            for level, foreign, lost in pool.imap_unordered(check_coarse, [k for k in MANIFEST if k[0]], 4):
                c = coarse.setdefault(level, [0, 0, 0])
                c[0] += 1; c[1] += foreign; c[2] += lost
    print(f'{A.world}: {len(REGIONS)} regions, {len(MANIFEST)} tiles, {time.time() - started:.0f} s')
    print(f'level 0: {total["tiles"]} tiles, {total["sent"]:,} blocks sent, {total["buried"]:,} buried blocks held back')
    print(f'         sent against the rule: {total["leaked"]}, allowed but missing: {total["missing"]}, any other difference: {total["wrong"]}')
    print(f'         floor under more than 5 blocks of water, sent: {total["deep"]:,}; ground without a tile: {total["absent"]}; tiles without a region: {len(extra)}')
    for level, (n, foreign, lost) in sorted(coarse.items()):
        print(f'level {level}: {n} tiles, columns that are no copy of a public one below: {foreign}, ground shown as void: {lost}')
    bad = total['leaked'] + total['missing'] + total['wrong'] + total['absent'] + len(extra) + sum(c[1] + c[2] for c in coarse.values())
    print('OK' if not bad else 'FAILED')
    sys.exit(bool(bad))
