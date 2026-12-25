// What every beta 1.7.3 block looks like. Numbers are positions in the 16x16 atlas terrain.png.

// Faces, in the order used everywhere
export const EAST = 0, WEST = 1, UP = 2, DOWN = 3, SOUTH = 4, NORTH = 5; // +x -x +y -y +z -z

// How other blocks treat a cell
export const HIDDEN = 0, AIR = 1, VOID = 2, OPAQUE = 3, LEAVES = 4, GLASS = 5, WATER = 6, LAVA = 7, ICE = 8, SHAPE = 9;

// Layers of the texture array that aren't plain atlas tiles
const EXTRA = ["birchLeaves", "wireCross", "wireLine", "wireCrossOn", "wireLineOn", "fire", "portal", "black"];
export const FRAMES = 16;

const USED = [
    0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 32, 33, 34, 35, 36,
    37, 39, 41, 42, 43, 44, 45, 46, 48, 49, 50, 51, 52, 53, 55, 56, 57, 58, 59, 60, 61, 62, 63, 64, 65, 66, 67, 68, 69, 70, 71,
    72, 73, 74, 75, 79, 80, 81, 82, 83, 84, 86, 87, 88, 89, 90, 91, 92, 93, 94, 95, 96, 97, 98, 99, 102, 103, 104, 105, 106,
    107, 108, 109, 110, 112, 113, 114, 115, 116, 117, 118, 119, 120, 121, 122, 123, 124, 128, 129, 130, 131, 132, 133, 134,
    135, 144, 145, 146, 147, 149, 150, 151, 152, 160, 161, 162, 163, 176, 177, 178, 179, 192, 193, 194, 195, 208, 209, 210,
    225,
];
export const TILE_LAYERS = USED;
export const LAYER = Object.fromEntries(EXTRA.map((name, i) => [name, USED.length + i]));
LAYER.water = USED.length + EXTRA.length;
LAYER.lava = LAYER.water + FRAMES;
export const LAYER_COUNT = LAYER.lava + FRAMES;

const layerOf = new Uint8Array(256);
USED.forEach((tile, layer) => (layerOf[tile] = layer));
export const L = (tile) => layerOf[tile];

// Class of every block id
export const CLASS = new Uint8Array(256).fill(OPAQUE);
for (const id of [6, 26, 27, 28, 29, 30, 31, 32, 33, 34, 36, 37, 38, 39, 40, 44, 50, 51, 53, 55, 59, 60, 63, 64, 65, 66, 67, 68, 69,
    70, 71, 72, 75, 76, 77, 78, 81, 83, 85, 90, 92, 93, 94, 96]) CLASS[id] = SHAPE;
CLASS[0] = AIR;
CLASS[18] = LEAVES;
CLASS[20] = CLASS[52] = GLASS;
CLASS[8] = CLASS[9] = WATER;
CLASS[10] = CLASS[11] = LAVA;
CLASS[79] = ICE;

// From level 1 up only these shapes are drawn, as boxes of this height in sixteenths. The rest is too small to matter.
export const COARSE_HEIGHT = new Uint8Array(256);
COARSE_HEIGHT[44] = 8;
COARSE_HEIGHT[53] = COARSE_HEIGHT[67] = 16;
COARSE_HEIGHT[60] = 15;
COARSE_HEIGHT[78] = 2;
COARSE_HEIGHT[81] = 16;

const all = (tile) => () => L(tile);
const column = (side, top, bottom = top) => (meta, face) => L(face === UP ? top : face === DOWN ? bottom : side);
const SLABS = [[5, 6], [192, 176], [4, 4], [16, 16]];
export const slab = (meta, face) => L((SLABS[meta & 7] ?? SLABS[0])[face === UP || face === DOWN ? 1 : 0]);
// Metadata 2 to 5 is the side the front is on
const FRONT = { 2: NORTH, 3: SOUTH, 4: WEST, 5: EAST };
const machine = (front) => (meta, face) => L(face === UP || face === DOWN ? 62 : face === (FRONT[meta] ?? SOUTH) ? front : 45);
const pumpkin = (front) => (meta, face) =>
    L(face === UP || face === DOWN ? 102 : face === [SOUTH, WEST, NORTH, EAST][meta & 3] ? front : 118);

const TEXTURES = {
    1: all(1), 2: column(3, 0, 2), 3: all(2), 4: all(16), 5: all(4), 7: all(17), 12: all(18), 13: all(19), 14: all(32), 15: all(33),
    16: all(34),
    17: (meta, face) => L(face === UP || face === DOWN ? 21 : [20, 116, 117][meta & 3] ?? 20),
    18: (meta) => ((meta & 3) === 1 ? L(132) : (meta & 3) === 2 ? LAYER.birchLeaves : L(52)),
    19: all(48), 20: all(49), 21: all(160), 22: all(144), 23: machine(46), 24: column(192, 176, 208), 25: all(74),
    35: (meta) => L(meta ? 113 + ((~meta & 8) >> 3) + (~meta & 7) * 16 : 64),
    41: all(23), 42: all(22), 43: slab, 44: slab, 45: all(7), 46: column(8, 9, 10), 47: column(35, 4), 48: all(36), 49: all(37),
    52: all(65), 53: all(4), 54: column(26, 25), 56: all(50), 57: all(24),
    58: (meta, face) => L(face === UP ? 43 : face === DOWN ? 4 : face === NORTH || face === WEST ? 60 : 59),
    60: (meta, face) => L(face === UP ? (meta ? 86 : 87) : 2),
    61: machine(44), 62: machine(61), 67: all(16), 73: all(51), 74: all(51), 78: all(66), 79: all(67), 80: all(66),
    81: column(70, 69, 71), 82: all(72), 84: column(74, 75, 74), 86: pumpkin(119), 87: all(103), 88: all(104), 89: all(105),
    91: pumpkin(120), 95: column(26, 25),
};

export function cubeLayer(id, meta, face) {
    return (TEXTURES[id] ?? TEXTURES[1])(meta, face);
}

// Leaves seen from far away, without holes
export const farLeaves = (meta) => ((meta & 3) === 1 ? L(133) : (meta & 3) === 2 ? LAYER.birchLeaves : L(53));
