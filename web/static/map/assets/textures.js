// Builds the texture array: one layer per tile of terrain.png, plus water, lava and a few others that beta makes in code.
// Without the client jar every tile gets a plain colour and a simple outline of our own.
import * as THREE from "three";
import { FRAMES, L, LAYER, LAYER_COUNT, TILE_LAYERS } from "./blocks.js";

const GRASS = [124, 189, 82], FOLIAGE = [84, 166, 46], SPRUCE = [97, 153, 97], BIRCH = [128, 167, 85];
const TINT = { 0: GRASS, 39: GRASS, 56: GRASS, 52: FOLIAGE, 53: FOLIAGE, 132: SPRUCE, 133: SPRUCE };

// Plain colours by position in the atlas
const DIRT = 0x866043, STONE = 0x7d7d7d, WOOD = 0x9c7f4e, IRON = 0xd8d8d8, LOG = 0x665132, BED = 0x8e1616;
const PLAIN = {
    0: 0x6a9f45, 1: STONE, 2: DIRT, 3: 0x7d8a4c, 4: WOOD, 5: 0xa8a8a8, 6: 0x9f9f9f, 7: 0x926357, 8: 0xaa4a35, 9: 0x9a4b38, 10: 0x9a4b38,
    11: 0xdcdcdc, 12: 0xb02a24, 13: 0xd9dc22, 15: 0x4b7a2b, 16: 0x7a7a7a, 17: 0x535353, 18: 0xdbd3a0, 19: 0x7f7c7b, 20: LOG,
    21: 0x9b7d4d, 22: 0xdbdbdb, 23: 0xf9ec4e, 24: 0x61dbd5, 25: 0x8f6a2c, 26: 0x8f6a2c, 27: 0x9a7431, 28: 0xb02a24, 29: 0x916d55,
    32: 0x8f8b7c, 33: 0x87827e, 34: 0x737373, 35: 0x6d5939, 36: 0x677967, 37: 0x14121d, 39: 0x6faa49, 41: 0x9a7431, 42: 0x9a7431,
    43: 0x6b472b, 44: 0x5c5c5c, 45: 0x6f6f6f, 46: 0x676767, 48: 0xb7b739, 49: 0xc0e4ea, 50: 0x818c8f, 51: 0x846b6b, 52: 0x40802a,
    53: 0x40802a, 55: 0x7b4f19, 56: 0x5f9a3c, 57: 0x8f6a2c, 58: 0x8f6a2c, 59: 0x7e6340, 60: 0x7e6340, 61: 0x9b6b3c, 62: 0x606060,
    63: 0x33512b, 64: 0xdedede, 65: 0x1b2a35, 66: 0xf0fbfb, 67: 0x7dadff, 68: 0xb5a79a, 69: 0x0d6418, 70: 0x0d6418, 71: 0x8fa365,
    72: 0x9ea4b0, 73: 0x94c065, 74: 0x6b4937, 75: 0x764f3f, 79: 0x6f9a55, 80: 0xffd86b, 81: 0x86642f, 82: 0xc0c0c0, 83: 0x79603a,
    84: 0x7e5d2d, 86: 0x4b290e, 87: 0x734b2d, 88: 0x00a010, 89: 0x1ea010, 90: 0x3aa012, 91: 0x5a9a14, 92: 0x7a9214, 93: 0x968a18,
    94: 0xa8841c, 95: 0xb4902a, 96: 0x6a5436, 97: 0x86642f, 98: 0xb8b8b8, 99: 0xff3a1c, 102: 0xc07615, 103: 0x6f3635, 104: 0x544033,
    105: 0x8f7647, 106: 0x7f8a4c, 107: 0x99815a, 108: 0x6a645c, 109: 0x616161, 110: 0x606060, 112: 0x7d6a4a, 113: 0x191616,
    114: 0x424242, 115: 0x5a2a1c, 116: 0x2d1c0c, 117: 0xcfcec9, 118: 0xc57918, 119: 0x8e4d0c, 120: 0xe8a72a, 121: 0xe4cdcf,
    122: 0xcfa88f, 123: 0x7b3a20, 124: 0xb7744c, 128: 0x7d6a4a, 129: 0xa12c28, 130: 0xd98199, 131: 0xa09a9a, 132: 0x4a6b4a,
    133: 0x4a6b4a, 134: BED, 135: 0xc7a7a7, 144: 0x1d47a6, 145: 0x384d18, 146: 0x41ae38, 147: 0xc09a9a, 149: BED, 150: BED,
    151: BED, 152: BED, 160: 0x667086, 161: 0x4f3220, 162: 0xb1a627, 163: 0x7d5a30, 176: 0xd8d09b, 177: 0x2e388d, 178: 0x6b8ac9,
    179: 0x9a7a30, 192: 0xdad29e, 193: 0x7f3db5, 194: 0xb350bc, 195: 0x8a6648, 208: 0xd5cc94, 209: 0x2e6e89, 210: 0xdb7d3e,
    225: 0x9aa1a1,
};

const bar = (x, y, a, b, c, d) => x >= a && x < b && y >= c && y < d;
const flower = (x, y) => Math.hypot(x - 7.5, y - 7) < 3 || bar(x, y, 7, 9, 9, 16);
const tuft = (x, y) => y > 3 + ((x * 7) % 5) * 2 && x % 3 !== 1;
const torch = (x, y) => bar(x, y, 7, 9, 6, 16);
const rails = (x, y) => bar(x, y, 2, 4, 0, 16) || bar(x, y, 12, 14, 0, 16) || (y % 4 < 2 && x > 0 && x < 15);
const curve = (x, y) => {
    const r = Math.hypot(16 - x, 16 - y);
    return (r > 2.5 && r < 4.5) || (r > 12 && r < 14) || (r < 15 && Math.floor(Math.atan2(16 - y, 16 - x) * 6) % 2 === 0);
};
const web = (x, y) => x === y || x === 15 - y || (Math.abs(x - 7.5) + Math.abs(y - 7.5)) % 5 < 1;
const crops = (height) => (x, y) => y >= 16 - height && x % 3 !== 2;
const OUTLINE = {
    11: web, 12: flower, 13: flower, 28: flower, 29: flower, 15: tuft, 63: tuft, 79: tuft, 39: tuft, 56: tuft, 55: tuft, 73: (x) => x % 4 < 2,
    80: torch, 99: torch, 115: torch, 96: torch, 128: rails, 163: rails, 179: rails, 195: rails, 112: curve,
    83: (x, y) => bar(x, y, 2, 4, 0, 16) || bar(x, y, 12, 14, 0, 16) || (y % 4 === 1 && x > 0 && x < 15),
    49: (x, y) => x === 0 || y === 0 || x === 15 || y === 15, 65: (x, y) => x % 3 === 0 || y % 3 === 0,
    52: (x, y) => (x * 5 + y * 3) % 7 !== 0, 132: (x, y) => (x * 5 + y * 3) % 7 !== 0, 70: (x, y) => x > 0 && x < 15,
    84: (x, y) => !(bar(x, y, 3, 7, 3, 7) || bar(x, y, 9, 13, 3, 7)), 81: (x, y) => !(y > 2 && y < 7 && x > 2 && x < 13 && x !== 7),
    82: (x, y) => !(y > 2 && y < 7 && x > 2 && x < 13 && x !== 7),
};
for (let i = 0; i < 8; i++) OUTLINE[88 + i] = crops(2 + 2 * i);

const S = 16;
const mix = (a, b, t) => a + (b - a) * t;
const rgb = (hex) => [hex >> 16, (hex >> 8) & 255, hex & 255];

// Noise that repeats over a tile and over all frames
function noise(seed, cells, turns) {
    const grid = [];
    let s = seed;
    const next = () => (s = (Math.imul(s, 1103515245) + 12345) >>> 0) / 2 ** 32;
    for (let i = 0; i < cells * cells * turns; i++) grid.push(next());
    const at = (x, y, t) => grid[(((x % cells) + cells) % cells) + cells * (((y % cells) + cells) % cells) + cells * cells * (t % turns)];
    const ease = (f) => f * f * (3 - 2 * f);
    return (x, y, t) => {
        x = (x / S) * cells; y = (y / S) * cells; t = (t / FRAMES) * turns;
        const X = Math.floor(x), Y = Math.floor(y), T = Math.floor(t), u = ease(x - X), v = ease(y - Y), w = ease(t - T);
        const flat = (k) => mix(mix(at(X, Y, k), at(X + 1, Y, k), u), mix(at(X, Y + 1, k), at(X + 1, Y + 1, k), u), v);
        return mix(flat(T), flat(T + 1), w);
    };
}

export async function buildTextures(available) {
    const data = new Uint8Array(S * S * 4 * LAYER_COUNT);
    const put = (layer, colour) => {
        const base = layer * S * S * 4;
        let r = 0, g = 0, b = 0, n = 0;
        for (let y = 0; y < S; y++) {
            for (let x = 0; x < S; x++) {
                const p = colour(x, y), o = base + (y * S + x) * 4;
                data.set(p, o);
                if (p[3] > 0) { r += data[o]; g += data[o + 1]; b += data[o + 2]; n++; }
            }
        }
        // See-through pixels get the average colour, so that mipmaps don't darken at the edges
        if (n) for (let o = base; o < base + S * S * 4; o += 4) if (data[o + 3] === 0) data.set([r / n, g / n, b / n], o);
    };

    const atlas = available ? await pixels("/api/map/textures/terrain.png").catch(() => null) : null;
    const read = atlas
        ? (tile) => {
            const width = atlas.width / 16, left = (tile & 15) * width, top = (tile >> 4) * width;
            return (x, y) => {
                const o = ((top + Math.floor((y * width) / S)) * atlas.width + left + Math.floor((x * width) / S)) * 4;
                return atlas.data.subarray(o, o + 4);
            };
        }
        : (tile) => {
            const c = rgb(PLAIN[tile] ?? 0x808080), inside = OUTLINE[tile];
            return (x, y) => [...c, !inside || inside(x, y) ? 255 : 0];
        };
    const tinted = (get, tint) => (x, y) => {
        const p = get(x, y);
        return [(p[0] * tint[0]) / 255, (p[1] * tint[1]) / 255, (p[2] * tint[2]) / 255, p[3]];
    };
    for (const tile of TILE_LAYERS) {
        let get = read(tile);
        if (atlas && TINT[tile]) get = tinted(get, TINT[tile]);
        if (atlas && tile === 3) {
            const side = read(3), overlay = tinted(read(38), GRASS);
            get = (x, y) => (overlay(x, y)[3] ? overlay(x, y) : side(x, y));
        }
        if (!atlas && tile === 3) get = (x, y) => [...rgb(y < 3 ? PLAIN[0] : DIRT), 255];
        put(L(tile), get);
    }
    put(LAYER.birchLeaves, atlas ? tinted(read(52), BIRCH) : (x, y) => [...rgb(0x70934a), OUTLINE[52](x, y) ? 255 : 0]);
    const cross = atlas ? read(164) : (x, y) => [255, 255, 255, bar(x, y, 7, 9, 0, 16) || bar(x, y, 0, 16, 7, 9) ? 255 : 0];
    const line = atlas ? read(165) : (x, y) => [255, 255, 255, bar(x, y, 0, 16, 7, 9) ? 255 : 0];
    put(LAYER.wireCross, tinted(cross, [90, 0, 0]));
    put(LAYER.wireLine, tinted(line, [90, 0, 0]));
    put(LAYER.wireCrossOn, tinted(cross, [255, 30, 20]));
    put(LAYER.wireLineOn, tinted(line, [255, 30, 20]));
    put(LAYER.black, () => [0, 0, 0, 255]);

    const coarse = noise(7, 4, 2), fine = noise(11, 8, 4), slow = noise(5, 3, 1);
    put(LAYER.fire, (x, y) => {
        const heat = (y / 15) * 0.8 + 0.12 + (coarse(x, y, 3) - 0.5) * 0.9;
        const l = Math.min(1, heat);
        return [Math.min(255, l * 155 + 100), l * l * 255, l ** 10 * 255, heat < 0.4 ? 0 : 255];
    });
    put(LAYER.portal, (x, y) => {
        const l = 0.72 * Math.abs(Math.sin(coarse(x, y, 0) * 9 + fine(x, y, 0) * 3));
        return [l * 100 + l * l * 155, l ** 4 * 255, l * 100 + 155, l * 100 + 155];
    });
    for (let f = 0; f < FRAMES; f++) {
        put(LAYER.water + f, (x, y) => {
            const l = Math.max(0, Math.min(1, (coarse(x, y, f) * 0.6 + fine(x, y, f) * 0.6 - 0.3) * 1.5)) ** 2;
            return [32 + l * 32, 50 + l * 64, 255, 146 + l * 50];
        });
        put(LAYER.lava + f, (x, y) => {
            const l = Math.max(0, Math.min(1, slow(x, y, f) * 0.7 + coarse(x, y, f) * 0.6 - 0.1));
            return [155 + l * 100, l * l * 255, l ** 4 * 128, 255];
        });
    }

    const texture = new THREE.DataArrayTexture(data, S, S, LAYER_COUNT);
    texture.format = THREE.RGBAFormat;
    texture.magFilter = THREE.NearestFilter;
    texture.minFilter = THREE.LinearMipmapLinearFilter;
    texture.wrapS = texture.wrapT = THREE.RepeatWrapping;
    texture.anisotropy = 4;
    texture.generateMipmaps = true;
    texture.needsUpdate = true;
    return texture;
}

async function pixels(url) {
    const response = await fetch(url);
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const bitmap = await createImageBitmap(await response.blob(), { premultiplyAlpha: "none", colorSpaceConversion: "none" });
    const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
    const context = canvas.getContext("2d", { willReadFrequently: true });
    context.drawImage(bitmap, 0, 0);
    return context.getImageData(0, 0, bitmap.width, bitmap.height);
}

// A picture from the jar, or what `draw` paints when there is none
export async function picture(name, available, width, height, draw) {
    const canvas = new OffscreenCanvas(width, height);
    const context = canvas.getContext("2d");
    try {
        if (!available) throw new Error("no client jar");
        const response = await fetch(`/api/map/textures/${name}.png`);
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        context.drawImage(await createImageBitmap(await response.blob()), 0, 0);
    } catch {
        draw(context);
    }
    const { data } = context.getImageData(0, 0, width, height);
    const texture = new THREE.DataTexture(new Uint8Array(data.buffer), width, height);
    texture.magFilter = texture.minFilter = THREE.NearestFilter;
    texture.wrapS = texture.wrapT = THREE.RepeatWrapping;
    texture.needsUpdate = true;
    return texture;
}
