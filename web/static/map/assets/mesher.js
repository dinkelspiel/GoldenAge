// Worker: fetches a tile, decodes it and turns it into triangles. docs/MAP.md explains the format.
import {
    AIR, CLASS, COARSE_HEIGHT, cubeLayer, DOWN, EAST, farLeaves, GLASS, HIDDEN, ICE, L, LAVA, LAYER, LEAVES, NORTH, OPAQUE,
    SHAPE, slab, SOUTH, UP, VOID, WATER, WEST,
} from "./blocks.js";

const N = 66, H = 128, CELLS = N * N * H;
const SX = N * H, SZ = H; // index = x*SX + z*SZ + y, x and z including the border
const STEP = [SX, -SX, 1, -1, SZ, -SZ];
// Beta's fixed brightness for each side, and its curve for light
const FACE_LIGHT = [0.6, 0.6, 1, 0.5, 0.8, 0.8];
const CURVE = Float32Array.from({ length: 16 }, (_, l) => ((l / 15) / ((1 - l / 15) * 3 + 1)) * 0.92 + 0.08);
const SHADOW = 0.22; // what an opaque block contributes to a corner

const ids = new Uint8Array(CELLS), aux = new Uint8Array(CELLS), cls = new Uint8Array(CELLS), bright = new Float32Array(CELLS);
// Found on the way: the highest and lowest cell of each column that isn't air or hidden ground, and where fluids and shapes are
const topOf = new Uint8Array(N * N), lowOf = new Uint8Array(N * N), wet = new Uint8Array(H);
let found = [];

class Quads {
    constructor() {
        this.data = new Uint32Array(1 << 18);
        this.n = 0;
    }
    // Positions in sixteenths of a cell (x, z) and of a block (y)
    vertex(x, y, z, u, v, layer, shade) {
        if (this.n + 3 > this.data.length) {
            const bigger = new Uint32Array(this.data.length * 2);
            bigger.set(this.data);
            this.data = bigger;
        }
        this.data[this.n++] = (x + 16) | ((z + 16) << 11) | (layer << 22);
        this.data[this.n++] = y | (Math.max(0, Math.min(255, Math.round(shade * 255))) << 12);
        this.data[this.n++] = (u & 0xffff) | ((v & 0xffff) << 16);
    }
    // Gives the buffer away; the page sends it back when it is done, so that nothing piles up to be collected
    take() {
        const out = { data: this.data, length: this.n };
        this.data = spare.pop() ?? new Uint32Array(1 << 18);
        this.n = 0;
        return out;
    }
}
const spare = [];
const solid = new Quads(), clear = new Quads();

function decode(raw) {
    const counts = raw.subarray(6, 6 + N * N);
    const runs = (raw.length - 6 - N * N) / 3;
    const at = 6 + N * N;
    let cell = 0, r = 0;
    for (let c = 0; c < N * N; c++) {
        for (let i = 0; i < counts[c]; i++, r++) {
            const end = cell + raw[at + r];
            ids.fill(raw[at + runs + r], cell, end);
            aux.fill(raw[at + 2 * runs + r], cell, end);
            cell = end;
        }
    }
    if (raw[0] !== 1 || cell !== CELLS || r !== runs) throw new Error("invalid tile");
}

// Fills in the class and brightness of every cell and returns the range of heights where something happens
function classify(level) {
    let low = H, high = 0;
    wet.fill(0);
    found = [];
    for (let column = 0, i = 0; column < N * N; column++) {
        let top = 0, bottom = H;
        for (let y = 0; y < H; y++, i++) {
            const id = ids[i], a = aux[i];
            let c, b;
            if (id === 0) {
                c = a === 0 ? HIDDEN : a === 255 ? VOID : AIR;
                b = a === 0 ? SHADOW : a === 255 ? 1 : CURVE[a];
            } else {
                c = CLASS[id];
                b = c === OPAQUE ? SHADOW : CURVE[a >> 4];
                if (y < low) low = y;
                if (y > high) high = y;
                if (c === SHAPE) {
                    if (level > 0 && !COARSE_HEIGHT[id]) c = AIR;
                    else found.push(i);
                } else if (c === WATER || c === LAVA || c === ICE) wet[y] = 1;
            }
            if (c !== HIDDEN && y < bottom) bottom = y;
            if (c !== AIR && c !== VOID) top = y;
            cls[i] = c;
            bright[i] = b;
        }
        topOf[column] = top;
        lowOf[column] = bottom;
    }
    return [Math.max(0, low - 1), Math.min(H - 1, high)];
}

// Greedy meshing of one plane of faces. key holds, for every cell of the plane, 0 or a packed look:
// layer (8 bits), then the brightness of the four corners (6 bits each).
const keys = new Uint32Array(H * 64);

function pack(layer, a, b, c, d) {
    const q = (v) => Math.min(63, Math.round(v * 63));
    return ((layer << 24) | (q(a) << 18) | (q(b) << 12) | (q(c) << 6) | q(d)) >>> 0;
}

function plane(face, slice, width, rows, size, out, used) {
    for (let v = 0; v < rows; v++) {
        if (!used[v]) continue;
        for (let u = 0; u < width; u++) {
            const key = keys[v * width + u];
            if (key === EMPTY) continue;
            const c00 = (key >> 18) & 63, c10 = (key >> 12) & 63, c11 = (key >> 6) & 63, c01 = key & 63;
            let w = 1, h = 1;
            // Only along directions in which the brightness doesn't change
            if (c00 === c10 && c01 === c11) while (u + w < width && keys[v * width + u + w] === key) w++;
            if (c00 === c01 && c10 === c11) {
                grow: while (v + h < rows) {
                    for (let i = 0; i < w; i++) if (keys[(v + h) * width + u + i] !== key) break grow;
                    h++;
                }
            }
            for (let j = 0; j < h; j++) keys.fill(EMPTY, (v + j) * width + u, (v + j) * width + u + w);
            emit(face, slice, u, v, w, h, key >>> 24, c00 / 63, c10 / 63, c11 / 63, c01 / 63, size, out);
            u += w - 1;
        }
    }
}
const EMPTY = 0xffffffff;

// Corner order is (u,v) (u+w,v) (u+w,v+h) (u,v+h), where for sides u is horizontal and v is up, for tops u is x and v is z
const PX = new Int32Array(4), PY = new Int32Array(4), PZ = new Int32Array(4), PU = new Int32Array(4), PV = new Int32Array(4);
function put(i, x, y, z, u, v) {
    PX[i] = x; PY[i] = y; PZ[i] = z; PU[i] = u; PV[i] = v;
}

function emit(face, slice, u, v, w, h, layer, a, b, c, d, size, out) {
    const U0 = u * 16, U1 = (u + w) * 16, V0 = v * 16, V1 = (v + h) * 16, t = 16 * Math.min(size, 8); // more would overflow, and nobody can tell
    const tu0 = u * t, tu1 = (u + w) * t, S = slice * 16 + (face === EAST || face === SOUTH || face === UP ? 16 : 0);
    if (face === EAST || face === WEST) {
        const s = face === EAST ? -1 : 1;
        put(0, S, V0, U0, s * tu0, -V0); put(1, S, V0, U1, s * tu1, -V0); put(2, S, V1, U1, s * tu1, -V1); put(3, S, V1, U0, s * tu0, -V1);
    } else if (face === SOUTH || face === NORTH) {
        const s = face === NORTH ? -1 : 1;
        put(0, U0, V0, S, s * tu0, -V0); put(1, U1, V0, S, s * tu1, -V0); put(2, U1, V1, S, s * tu1, -V1); put(3, U0, V1, S, s * tu0, -V1);
    } else {
        const tv0 = v * t, tv1 = (v + h) * t;
        put(0, U0, S, V0, tu0, tv0); put(1, U1, S, V0, tu1, tv0); put(2, U1, S, V1, tu1, tv1); put(3, U0, S, V1, tu0, tv1);
    }
    // Counter-clockwise from outside
    const way = face === EAST || face === UP || face === NORTH ? 3 : 1;
    // Split along the brighter diagonal, or corners look bent
    let k = a + c < b + d ? 1 : 0;
    for (let i = 0; i < 4; i++, k = (k + way) & 3) out.vertex(PX[k], PY[k], PZ[k], PU[k], PV[k], layer, k === 0 ? a : k === 1 ? b : k === 2 ? c : d);
}

// The four corners of a face, each lit by the four cells that meet there, in the order of emit
const corner = [0, 0, 0, 0];
function occlusion(front, du, dv, light) {
    const mid = bright[front];
    const at = (su, sv) => {
        const a = front + su * du, b = front + sv * dv;
        const blocked = (cls[a] === OPAQUE || cls[a] === HIDDEN) && (cls[b] === OPAQUE || cls[b] === HIDDEN);
        return ((mid + bright[a] + bright[b] + (blocked ? SHADOW : bright[a + sv * dv])) / 4) * light;
    };
    corner[0] = at(-1, -1);
    corner[1] = at(1, -1);
    corner[2] = at(1, 1);
    corner[3] = at(-1, 1);
}

const usedRows = new Uint8Array(H);

function cubes(level, low, high, fill) {
    const size = 1 << level;
    const smoothSides = level < 2;
    const solidFill = level > 0;
    for (let face = 0; face < 6; face++) {
        const step = STEP[face], light = FACE_LIGHT[face];
        const vertical = face === UP || face === DOWN;
        const side = !vertical;
        // u and v directions of the plane
        const du = vertical ? SX : face === EAST || face === WEST ? SZ : SX;
        const dv = vertical ? SZ : 1;
        const slices = vertical ? high - low + 1 : 64;
        const rows = vertical ? 64 : H;
        for (let s = 0; s < slices; s++) {
            const slice = vertical ? low + s : s;
            const border = side && (face === EAST || face === SOUTH ? s === 63 : s === 0);
            const base = vertical ? SX + SZ + slice : face === EAST || face === WEST ? (s + 1) * SX + SZ : SX + (s + 1) * SZ;
            let any = false;
            usedRows.fill(0);
            keys.fill(EMPTY, 0, rows * 64);
            for (let u = 0; u < 64; u++) {
                let from = 0, to = 63;
                if (side) {
                    // Between the top of the column and the lowest place where it or its neighbour is open
                    const column = (base + u * du) >> 7;
                    from = topOf[column];
                    to = border ? low : Math.max(low, Math.min(lowOf[column], lowOf[column + (step >> 7)]));
                }
                let above = fill, depth = 99; // the look of the block above, for hidden cells
                for (let v = from; vertical ? v <= to : v >= to; vertical ? v++ : v--) {
                    const i = base + u * du + v * dv;
                    const c = cls[i];
                    if (c === OPAQUE && side) {
                        above = cubeLayer(ids[i], aux[i] & 15, face);
                        if (ids[i] === 2) above = L(2);
                        depth = 0;
                    } else depth++;
                    if (c === AIR || c === VOID || c >= WATER) continue;
                    if (face === DOWN && slice === 0) continue;
                    const top = face === UP && slice === H - 1;
                    const j = i + step;
                    const n = top ? AIR : cls[j];
                    let layer = -1, plain = false;
                    if (c === OPAQUE || c === HIDDEN) {
                        if (n === VOID || (border && (n === OPAQUE || n === HIDDEN))) {
                            // A wall: the edge of the world, or behind it a neighbour of another level
                            plain = true;
                            layer = c === OPAQUE ? cubeLayer(ids[i], aux[i] & 15, face) : depth < 4 ? above : fill;
                        } else if (n === OPAQUE || n === HIDDEN || n === LAVA && c === HIDDEN) continue;
                        else if (c === HIDDEN) {
                            // Next to daylight there is only one thing that isn't sent: a place without light
                            plain = true;
                            layer = solidFill ? (vertical ? fill : depth < 4 ? above : fill) : LAYER.black;
                        } else layer = cubeLayer(ids[i], aux[i] & 15, face);
                    } else if (c === LEAVES) {
                        // As with fancy graphics, leaves behind leaves are drawn too, or one looks right through a tree
                        if (n === OPAQUE || n === HIDDEN || (n === LEAVES && level) || n === VOID) continue;
                        layer = level ? farLeaves(aux[i] & 15) : cubeLayer(18, aux[i] & 15, face);
                    } else {
                        if (n === OPAQUE || n === HIDDEN || n === GLASS || n === VOID) continue;
                        layer = cubeLayer(ids[i], 0, face);
                    }
                    if (c === OPAQUE) {
                        // Beta looks at the neighbours for these
                        if (ids[i] === 2 && side && !plain && (ids[i + 1] === 78 || ids[i + 1] === 80)) layer = L(68);
                        else if (ids[i] === 54 && level === 0) layer = chest(i, face);
                    }
                    let key;
                    if (plain) {
                        const b = n === VOID || n === OPAQUE || n === HIDDEN ? 1 : bright[j];
                        const q = (smoothSides ? b : b > 0.45 ? 1 : 0.35) * light;
                        key = pack(layer, q, q, q, q);
                    } else if (side && !smoothSides) {
                        // Two steps of light are enough from here, and make for larger faces
                        const q = (n === VOID || bright[j] > 0.45 ? 1 : 0.35) * light;
                        key = pack(layer, q, q, q, q);
                    } else if (top) key = pack(layer, light, light, light, light);
                    else {
                        occlusion(j, du, dv, light);
                        key = pack(layer, corner[0], corner[1], corner[2], corner[3]);
                    }
                    keys[v * 64 + u] = key;
                    usedRows[v] = 1;
                    any = true;
                }
            }
            if (border && low > 0) {
                // Down to the bottom of the world
                const q = pack(fill, light, light, light, light);
                for (let u = 0; u < 64; u++) {
                    if (cls[base + u * du] === VOID) continue;
                    for (let v = 0; v < low; v++) keys[v * 64 + u] = q;
                    any = true;
                }
                usedRows.fill(1, 0, low);
            }
            if (any) plane(face, slice, 64, rows, size, solid, usedRows);
        }
    }
    inland(low, size, fill);
}

// Missing chunks inside a tile need walls below the heights that cubes() looks at as well
function inland(low, size, fill) {
    if (low === 0) return;
    for (const face of [EAST, WEST, SOUTH, NORTH]) {
        const along = face === EAST || face === WEST ? SZ : SX, across = face === EAST || face === WEST ? SX : SZ;
        const light = FACE_LIGHT[face];
        for (let s = 0; s < 64; s++) {
            if (face === EAST || face === SOUTH ? s === 63 : s === 0) continue;
            for (let u = 0; u < 64; u++) {
                const i = (s + 1) * across + (u + 1) * along;
                if (cls[i] !== VOID && cls[i + STEP[face]] === VOID) emit(face, s, u, 0, 1, low, fill, light, light, light, light, size, solid);
            }
        }
    }
}

// A chest faces away from what is behind it, and two of them share one front
function chest(i, face) {
    if (face === UP || face === DOWN) return L(25);
    const is = (d) => ids[i + STEP[d]] === 54, wall = (d) => cls[i + STEP[d]] === OPAQUE && !is(d);
    if (is(NORTH) || is(SOUTH)) {
        if (face === NORTH || face === SOUTH) return L(26);
        const other = i + STEP[is(NORTH) ? NORTH : SOUTH];
        const blocked = (d) => wall(d) || (cls[other + STEP[d]] === OPAQUE && ids[other + STEP[d]] !== 54);
        const front = blocked(EAST) && !blocked(WEST) ? WEST : EAST;
        const left = is(face === EAST ? NORTH : SOUTH);
        return L(face === front ? (left ? 41 : 42) : left ? 57 : 58);
    }
    if (is(EAST) || is(WEST)) {
        if (face === EAST || face === WEST) return L(26);
        const other = i + STEP[is(EAST) ? EAST : WEST];
        const blocked = (d) => wall(d) || (cls[other + STEP[d]] === OPAQUE && ids[other + STEP[d]] !== 54);
        const front = blocked(SOUTH) && !blocked(NORTH) ? NORTH : SOUTH;
        const left = is(face === SOUTH ? EAST : WEST);
        return L(face === front ? (left ? 41 : 42) : left ? 57 : 58);
    }
    let front = SOUTH;
    if (wall(SOUTH) && !wall(NORTH)) front = NORTH;
    if (wall(WEST) && !wall(EAST)) front = EAST;
    if (wall(EAST) && !wall(WEST)) front = WEST;
    return L(face === front ? 27 : 26);
}

// Water, lava, ice and portals

function fluidHeight(i, kind) {
    // The surface is lower the further it has flowed
    if (cls[i + 1] === kind) return 16;
    const meta = aux[i] & 15;
    return 16 * (1 - (meta >= 8 ? 1 : meta + 1) / 9);
}

// Height of the corner between four cells, as beta averages it
function fluidCorner(i, sx, sz, kind, above) {
    let sum = 0, n = 0;
    for (const j of [i, i + sx * SX, i + sz * SZ, i + sx * SX + sz * SZ]) {
        if (above && cls[j + 1] === kind) return 16;
        if (cls[j] === kind) {
            const meta = aux[j] & 15, h = meta >= 8 ? 1 : meta + 1;
            const weight = meta >= 8 || meta === 0 ? 11 : 1;
            sum += (h / 9) * weight;
            n += weight;
        } else if (cls[j] !== OPAQUE && cls[j] !== HIDDEN && cls[j] !== VOID) {
            sum++;
            n++;
        }
    }
    return Math.round(16 * (1 - sum / n));
}

function fluids(level, low, high) {
    const size = 1 << level, t = 16 * Math.min(size, 8);
    const open = (c) => c === AIR || c === SHAPE || c === LEAVES || c === GLASS || c === ICE || c === WATER || c === LAVA;
    for (let y = low; y <= high; y++) {
        if (!wet[y]) continue;
        // Still surfaces are one flat sheet and get merged
        let any = false;
        keys.fill(EMPTY, 0, 64 * 64);
        usedRows.fill(0);
        for (let x = 0; x < 64; x++) {
            for (let z = 0; z < 64; z++) {
                const i = (x + 1) * SX + (z + 1) * SZ + y;
                const c = cls[i];
                if (c !== WATER && c !== LAVA && c !== ICE) continue;
                const out = c === LAVA ? solid : clear;
                const layer = c === LAVA ? LAYER.lava : c === WATER ? LAYER.water : L(67);
                const light = (j) => (c === LAVA ? 1 : cls[j] === VOID || cls[j] === HIDDEN ? 1 : bright[j]);
                const up = y === H - 1 ? AIR : cls[i + 1];
                let heights = [16, 16, 16, 16]; // corners -x-z, +x-z, +x+z, -x+z
                if (c !== ICE && up !== c) {
                    heights = level
                        ? Array(4).fill(14)
                        : [[-1, -1], [1, -1], [1, 1], [-1, 1]].map(([a, b]) => fluidCorner(i, a, b, c, y < H - 1));
                }
                if (up !== c && (open(up) || (c !== ICE && up === OPAQUE && Math.min(...heights) < 16))) {
                    const shade = y === H - 1 ? 1 : up === OPAQUE ? 0.5 : light(i + 1);
                    if (c === WATER && heights.every((h) => h === 14)) {
                        keys[z * 64 + x] = pack(layer, shade, shade, shade, shade);
                        usedRows[z] = 1;
                        any = true;
                    } else {
                        const X = x * 16, Z = z * 16, Y = y * 16;
                        out.vertex(X, Y + heights[0], Z, x * t, z * t, layer, shade);
                        out.vertex(X, Y + heights[3], Z + 16, x * t, z * t + t, layer, shade);
                        out.vertex(X + 16, Y + heights[2], Z + 16, x * t + t, z * t + t, layer, shade);
                        out.vertex(X + 16, Y + heights[1], Z, x * t + t, z * t, layer, shade);
                    }
                }
                for (const face of [EAST, WEST, SOUTH, NORTH]) {
                    const j = i + STEP[face], n = cls[j];
                    if (n === c || n === OPAQUE || n === HIDDEN || (c === WATER && n === ICE)) continue;
                    const [a, b] = { [EAST]: [2, 1], [WEST]: [0, 3], [SOUTH]: [3, 2], [NORTH]: [1, 0] }[face];
                    const xz = [[x, z], [x + 1, z], [x + 1, z + 1], [x, z + 1]];
                    const shade = light(j) * (c === LAVA ? 1 : FACE_LIGHT[face]);
                    const Y = y * 16;
                    out.vertex(xz[a][0] * 16, Y, xz[a][1] * 16, 0, 16, layer, shade);
                    out.vertex(xz[b][0] * 16, Y, xz[b][1] * 16, t, 16, layer, shade);
                    out.vertex(xz[b][0] * 16, Y + heights[b], xz[b][1] * 16, t, 16 - heights[b], layer, shade);
                    out.vertex(xz[a][0] * 16, Y + heights[a], xz[a][1] * 16, 0, 16 - heights[a], layer, shade);
                }
                const under = y > 0 ? cls[i - 1] : HIDDEN;
                if (under === AIR || under === SHAPE) {
                    const X = x * 16, Z = z * 16, Y = y * 16, shade = light(i - 1) * 0.5;
                    out.vertex(X, Y, Z, 0, 0, layer, shade);
                    out.vertex(X + 16, Y, Z, t, 0, layer, shade);
                    out.vertex(X + 16, Y, Z + 16, t, t, layer, shade);
                    out.vertex(X, Y, Z + 16, 0, t, layer, shade);
                }
            }
        }
        if (any) sheet(y, size);
    }
}

function sheet(y, size) {
    const before = clear.n;
    plane(UP, y, 64, 64, size, clear, usedRows);
    // The sheet lies a little below the top of its cell
    for (let i = before + 1; i < clear.n; i += 3) clear.data[i] -= 2;
}

// Shapes that aren't cubes. Everything in sixteenths from the corner of the cell.

let ox = 0, oy = 0, oz = 0, shine = 1, sink = solid;

// a, b, c, d counter-clockwise as seen; each is [x, y, z, u, v]
function quad(layer, light, a, b, c, d, both = false) {
    for (const p of [a, b, c, d]) sink.vertex(Math.round(ox + p[0]), Math.round(oy + p[1]), Math.round(oz + p[2]), p[3], p[4], layer, light * shine);
    if (both) for (const p of [d, c, b, a]) sink.vertex(Math.round(ox + p[0]), Math.round(oy + p[1]), Math.round(oz + p[2]), p[3], p[4], layer, light * shine);
}

// Rotates texture coordinates in quarter turns
function spin(u, v, turns) {
    for (let i = 0; i < (turns & 3); i++) [u, v] = [16 - v, u];
    return [u, v];
}

// tex gives the layer of a face, or [layer, quarter turns, mirrored]. Coordinates on the texture follow the position, as in beta.
function box(x0, y0, z0, x1, y1, z1, tex, skip = 0) {
    const side = (face, corners) => {
        if (skip & (1 << face)) return;
        const t = typeof tex === "function" ? tex(face) : tex;
        const [layer, turns, mirrored] = Array.isArray(t) ? t : [t, 0];
        quad(layer, FACE_LIGHT[face], ...corners.map(([x, y, z, u, v]) => [x, y, z, ...spin(mirrored ? 16 - u : u, v, turns)]));
    };
    side(EAST, [[x1, y0, z1, 16 - z1, 16 - y0], [x1, y0, z0, 16 - z0, 16 - y0], [x1, y1, z0, 16 - z0, 16 - y1], [x1, y1, z1, 16 - z1, 16 - y1]]);
    side(WEST, [[x0, y0, z0, z0, 16 - y0], [x0, y0, z1, z1, 16 - y0], [x0, y1, z1, z1, 16 - y1], [x0, y1, z0, z0, 16 - y1]]);
    side(UP, [[x0, y1, z0, x0, z0], [x0, y1, z1, x0, z1], [x1, y1, z1, x1, z1], [x1, y1, z0, x1, z0]]);
    side(DOWN, [[x0, y0, z0, x0, z0], [x1, y0, z0, x1, z0], [x1, y0, z1, x1, z1], [x0, y0, z1, x0, z1]]);
    side(SOUTH, [[x0, y0, z1, x0, 16 - y0], [x1, y0, z1, x1, 16 - y0], [x1, y1, z1, x1, 16 - y1], [x0, y1, z1, x0, 16 - y1]]);
    side(NORTH, [[x1, y0, z0, 16 - x1, 16 - y0], [x0, y0, z0, 16 - x0, 16 - y0], [x0, y1, z0, 16 - x0, 16 - y1], [x1, y1, z0, 16 - x1, 16 - y1]]);
}

// A flat piece of texture standing on (xa,za)-(xb,zb), seen from both sides
function sheetOf(layer, xa, za, xb, zb, y0 = 0, y1 = 16, light = 1) {
    quad(layer, light, [xa, y0, za, 0, 16], [xb, y0, zb, 16, 16], [xb, y1, zb, 16, 16 - (y1 - y0)], [xa, y1, za, 0, 16 - (y1 - y0)], true);
}

function cross(layer) {
    sheetOf(layer, 1, 1, 15, 15);
    sheetOf(layer, 1, 15, 15, 1);
}

// Lying on the ground, texture turned a number of quarters. Heights are for the corners -x-z, +x-z, +x+z, -x+z.
function carpet(layer, turns, heights = [1, 1, 1, 1]) {
    const uv = [[0, 0], [16, 0], [16, 16], [0, 16]].map(([u, v]) => spin(u, v, turns));
    const at = [[0, 0], [16, 0], [16, 16], [0, 16]].map(([x, z], i) => [x, heights[i], z, ...uv[i]]);
    quad(layer, 1, at[0], at[3], at[2], at[1], heights.some((h) => h > 1));
}

function torch(layer, meta, lift = 0, cx = 8, cz = 8) {
    const [bx, bz, tx, tz, y] = { 1: [0, 8, 4, 8, 3], 2: [16, 8, 12, 8, 3], 3: [8, 0, 8, 4, 3], 4: [8, 16, 8, 12, 3] }[meta] ?? [cx, cz, cx, cz, lift];
    // Each side is a whole texture whose empty part is cut away, leaning from the bottom centre to the top centre at height 10
    const lx = ((tx - bx) * 16) / 10, lz = ((tz - bz) * 16) / 10;
    for (const [dx, dz, light] of [[1, 0, 0.6], [-1, 0, 0.6], [0, 1, 0.8], [0, -1, 0.8]]) {
        const ax = bx + dx - 8 * dz, az = bz + dz + 8 * dx, cx2 = bx + dx + 8 * dz, cz2 = bz + dz - 8 * dx;
        quad(layer, light, [ax, y, az, 0, 16], [cx2, y, cz2, 16, 16], [cx2 + lx, y + 16, cz2 + lz, 16, 0], [ax + lx, y + 16, az + lz, 0, 0], true);
    }
    const Y = y + 10;
    quad(layer, 1, [tx - 1, Y, tz - 1, 7, 6], [tx - 1, Y, tz + 1, 7, 8], [tx + 1, Y, tz + 1, 9, 8], [tx + 1, Y, tz - 1, 9, 6]);
}

// A stick two sixteenths thick from one point to another
function rod(layer, from, to) {
    const d = to.map((v, k) => v - from[k]), n = Math.hypot(...d);
    const flat = Math.abs(d[0]) > Math.abs(d[2]) ? [0, 0, 1] : [1, 0, 0]; // across, and level
    const up = [d[1] * flat[2] - d[2] * flat[1], d[2] * flat[0] - d[0] * flat[2], d[0] * flat[1] - d[1] * flat[0]].map((v) => v / n);
    const at = (p, a, b, u, v) => [...p.map((c, k) => c + flat[k] * a + up[k] * b), u, v];
    for (const [a, b, c, e] of [[-1, -1, 1, -1], [1, -1, 1, 1], [1, 1, -1, 1], [-1, 1, -1, -1]]) {
        quad(layer, b === e ? 0.8 : 0.6, at(from, a, b, 7, 16), at(from, c, e, 9, 16), at(to, c, e, 9, 6), at(to, a, b, 7, 6), true);
    }
    quad(layer, 1, at(to, -1, -1, 7, 8), at(to, 1, -1, 9, 8), at(to, 1, 1, 9, 6), at(to, -1, 1, 7, 6), true);
}

const isWire = (i) => ids[i] === 55 || ids[i] === 75 || ids[i] === 76 || ids[i] === 69 || ids[i] === 77 || ids[i] === 70 || ids[i] === 72 || ids[i] === 93 || ids[i] === 94;

// Piston sides have their wooden end at the top of the texture; these turn it towards the front
function pistonSide(facing, face) {
    if (facing === UP) return 0;
    if (facing === DOWN) return 2;
    if (face === UP) return { [NORTH]: 0, [SOUTH]: 2, [WEST]: 1, [EAST]: 3 }[facing];
    if (face === DOWN) return { [NORTH]: 0, [SOUTH]: 2, [WEST]: 1, [EAST]: 3 }[facing];
    const right = { [SOUTH]: EAST, [NORTH]: WEST, [EAST]: NORTH, [WEST]: SOUTH }[face];
    return facing === right ? 3 : 1;
}

// A box that is `from` to `to` along an axis, measured from the back of the facing
function along(facing, from, to, a, b, tex, skip) {
    const lo = [EAST, UP, SOUTH].includes(facing) ? from : 16 - to, hi = lo + to - from;
    if (facing === EAST || facing === WEST) box(lo, a, a, hi, b, b, tex, skip);
    else if (facing === UP || facing === DOWN) box(a, lo, a, b, hi, b, tex, skip);
    else box(a, a, lo, b, b, hi, tex, skip);
}
const PISTON = [DOWN, UP, NORTH, SOUTH, WEST, EAST];
const OPPOSITE = [WEST, EAST, DOWN, UP, NORTH, SOUTH];

const SHAPES = {
    6: (m) => cross(L([15, 63, 79][m & 3] ?? 15)),
    26: (m) => {
        const head = m & 8, turns = [1, 2, 3, 0][m & 3]; // which way the head points: +z -x -z +x
        const to = [SOUTH, WEST, NORTH, EAST][m & 3];
        const right = { [SOUTH]: EAST, [NORTH]: WEST, [EAST]: NORTH, [WEST]: SOUTH };
        const hide = (1 << DOWN) | (1 << (head ? OPPOSITE[to] : to));
        box(0, 0, 0, 16, 9, 16, (face) => {
            if (face === UP) return [L(head ? 135 : 134), 4 - turns];
            if (face === to || face === OPPOSITE[to]) return L(head ? 152 : 149);
            return [L(head ? 151 : 150), 0, right[face] !== to];
        }, hide);
    },
    27: (m) => rail(L(m & 8 ? 179 : 163), m & 7),
    28: (m) => rail(L(195), m & 7),
    66: (m) => (m >= 6 ? carpet(L(112), [0, 3, 2, 1][m - 6] ?? 0) : rail(L(128), m)),
    29: (m) => piston(m, 106),
    33: (m) => piston(m, 107),
    34: (m) => {
        const f = PISTON[m & 7] ?? UP;
        along(f, 12, 16, 0, 16, (face) => (face === f ? L(m & 8 ? 106 : 107) : face === OPPOSITE[f] ? L(107) : [L(108), pistonSide(f, face)]));
        along(f, 0, 12, 6, 10, (face) => [L(108), pistonSide(f, face)], (1 << f) | (1 << OPPOSITE[f]));
    },
    30: () => cross(L(11)),
    31: (m, i, x, z) => {
        // Beta moves every tuft a little
        let r = (Math.imul(x, 3129871) ^ Math.imul(z, 116129781) ^ (i & 127)) | 0;
        r = (Math.imul(Math.imul(r, r), 42317861) + Math.imul(r, 11)) | 0;
        const dx = ((r >> 16) & 7) - 4, dz = ((r >> 24) & 7) - 4;
        ox += dx; oz += dz;
        cross(L(m === 1 ? 39 : m === 2 ? 56 : 55));
        ox -= dx; oz -= dz;
    },
    32: () => cross(L(55)), 37: () => cross(L(13)), 38: () => cross(L(12)), 39: () => cross(L(29)), 40: () => cross(L(28)),
    83: () => cross(L(73)),
    44: (m, i) => box(0, 0, 0, 16, 8, 16, (f) => slab(m, f), covered(i, 8)),
    50: (m) => torch(L(80), m), 75: (m) => torch(L(115), m), 76: (m) => torch(L(99), m),
    51: () => {
        const f = LAYER.fire;
        shine = 1;
        cross(f);
        for (const p of [[0, 0, 16, 0], [0, 16, 16, 16], [0, 0, 0, 16], [16, 0, 16, 16]]) sheetOf(f, ...p);
    },
    53: (m, i) => stairs(m, i, L(4)), 67: (m, i) => stairs(m, i, L(16)),
    55: (m, i) => {
        // Climbs a block with wire on top, unless something solid is above this one
        const up = (f) => cls[i + 1] !== OPAQUE && cls[i + STEP[f]] === OPAQUE && ids[i + STEP[f] + 1] === 55;
        const has = (f) => isWire(i + STEP[f]) || (cls[i + STEP[f]] !== OPAQUE && ids[i + STEP[f] - 1] === 55) || up(f);
        const [e, w, s, n] = [EAST, WEST, SOUTH, NORTH].map(has);
        const on = m > 0 ? "On" : "", line = LAYER["wireLine" + on];
        if ((e || w) && !s && !n) carpet(line, 0);
        else if ((s || n) && !e && !w) carpet(line, 1);
        else {
            // The arms that lead nowhere are cut off; without any neighbour all four stay
            const alone = !e && !w && !s && !n;
            const x0 = w || alone ? 0 : 5, x1 = e || alone ? 16 : 11, z0 = n || alone ? 0 : 5, z1 = s || alone ? 16 : 11;
            quad(LAYER["wireCross" + on], 1, [x0, 1, z0, x0, z0], [x0, 1, z1, x0, z1], [x1, 1, z1, x1, z1], [x1, 1, z0, x1, z0]);
        }
        if (up(EAST)) quad(line, 1, [15, 0, 0, 0, 0], [15, 0, 16, 0, 16], [15, 17, 16, 16, 16], [15, 17, 0, 16, 0], true);
        if (up(WEST)) quad(line, 1, [1, 0, 0, 0, 0], [1, 0, 16, 0, 16], [1, 17, 16, 16, 16], [1, 17, 0, 16, 0], true);
        if (up(SOUTH)) quad(line, 1, [0, 0, 15, 0, 0], [16, 0, 15, 0, 16], [16, 17, 15, 16, 16], [0, 17, 15, 16, 0], true);
        if (up(NORTH)) quad(line, 1, [0, 0, 1, 0, 0], [16, 0, 1, 0, 16], [16, 17, 1, 16, 16], [0, 17, 1, 16, 0], true);
    },
    59: (m) => {
        const t = L(88 + Math.min(7, m));
        oy -= 1;
        for (const o of [4, 12]) {
            sheetOf(t, o, 0, o, 16);
            sheetOf(t, 0, o, 16, o);
        }
        oy += 1;
    },
    60: (m, i) => box(0, 0, 0, 16, 15, 16, (f) => cubeLayer(60, m, f), covered(i, 15)),
    63: (m) => {
        const a = (m * Math.PI) / 8, c = Math.cos(a), s = Math.sin(a);
        turned(c, s, -8, 9, -0.8, 8, 17, 0.8, L(4));
        turned(c, s, -0.8, 0, -0.8, 0.8, 9, 0.8, L(20));
    },
    68: (m) => {
        const z = { 2: [0, 4, 14, 16, 12, 16], 3: [0, 4, 0, 16, 12, 2], 4: [14, 4, 0, 16, 12, 16], 5: [0, 4, 0, 2, 12, 16] }[m] ?? [0, 4, 0, 16, 12, 2];
        box(...z, L(4));
    },
    64: (m) => door(m, 97, 81), 71: (m) => door(m, 98, 82),
    65: (m) => {
        const t = L(83);
        if (m === 2) sheetOf(t, 0, 15, 16, 15, 0, 16, 0.8);
        else if (m === 3) sheetOf(t, 0, 1, 16, 1, 0, 16, 0.8);
        else if (m === 4) sheetOf(t, 15, 0, 15, 16, 0, 16, 0.6);
        else sheetOf(t, 1, 0, 1, 16, 0, 16, 0.6);
    },
    69: (m) => {
        const on = m & 8, cobble = L(16), stick = L(96), slant = on ? -6 : 6;
        const [base, from, to] = {
            1: [[0, 4, 5, 3, 12, 11], [1, 8, 8], [8, 8 + slant, 8]],
            2: [[13, 4, 5, 16, 12, 11], [15, 8, 8], [8, 8 + slant, 8]],
            3: [[5, 4, 0, 11, 12, 3], [8, 8, 1], [8, 8 + slant, 8]],
            4: [[5, 4, 13, 11, 12, 16], [8, 8, 15], [8, 8 + slant, 8]],
            5: [[5, 0, 4, 11, 3, 12], [8, 1, 8], [8, 8, 8 + slant]],
        }[m & 7] ?? [[4, 0, 5, 12, 3, 11], [8, 1, 8], [8 + slant, 8, 8]];
        box(...base, cobble);
        rod(stick, from, to);
    },
    70: (m) => box(1, 0, 1, 15, 1, 15, L(1)), 72: (m) => box(1, 0, 1, 15, 1, 15, L(4)),
    77: (m) => {
        const d = m & 8 ? 1 : 2;
        const b = { 1: [0, 6, 5, d, 10, 11], 2: [16 - d, 6, 5, 16, 10, 11], 3: [5, 6, 0, 11, 10, d], 4: [5, 6, 16 - d, 11, 10, 16] }[m & 7];
        if (b) box(...b, L(1));
    },
    78: (m, i) => box(0, 0, 0, 16, 2 * ((m & 7) + 1), 16, L(66), covered(i, 2)),
    81: (m, i) => {
        // The sides stand in by one, but the tops cover the whole cell
        const t = L(70);
        const up = ids[i + 1] === 81 ? 1 << UP : 0;
        box(0, 0, 0, 16, 16, 16, (f) => cubeLayer(81, 0, f), 0b110011 | up);
        for (const [f, p] of [[EAST, [15, 16, 15, 0]], [WEST, [1, 0, 1, 16]], [SOUTH, [0, 15, 16, 15]], [NORTH, [16, 1, 0, 1]]]) {
            quad(t, FACE_LIGHT[f], [p[0], 0, p[1], 0, 16], [p[2], 0, p[3], 16, 16], [p[2], 16, p[3], 16, 0], [p[0], 16, p[1], 0, 0], true);
        }
    },
    85: (m, i) => {
        const t = L(4);
        box(6, 0, 6, 10, 16, 10, t, ids[i + 1] === 85 ? 1 << UP : 0);
        const to = (f) => ids[i + STEP[f]] === 85;
        for (const y of [6, 12]) {
            if (to(EAST)) box(10, y, 7, 16, y + 3, 9, t, 0b11);
            if (to(WEST)) box(0, y, 7, 6, y + 3, 9, t, 0b11);
            if (to(SOUTH)) box(7, y, 10, 9, y + 3, 16, t, 0b110000);
            if (to(NORTH)) box(7, y, 0, 9, y + 3, 6, t, 0b110000);
        }
    },
    90: (m, i) => {
        sink = clear;
        shine = 1;
        const alongX = ids[i + SX] === 90 || ids[i - SX] === 90 || ids[i + SX] === 49 || ids[i - SX] === 49;
        if (alongX) { sheetOf(LAYER.portal, 0, 6, 16, 6); sheetOf(LAYER.portal, 0, 10, 16, 10); }
        else { sheetOf(LAYER.portal, 6, 0, 6, 16); sheetOf(LAYER.portal, 10, 0, 10, 16); }
        sink = solid;
    },
    92: (m) => {
        const eaten = 1 + (m & 7) * 2;
        box(eaten, 0, 1, 15, 8, 15, (f) => L(f === UP ? 121 : f === DOWN ? 124 : f === WEST && eaten > 1 ? 123 : 122), 0);
    },
    93: (m) => repeater(m, 131, 115), 94: (m) => repeater(m, 147, 99),
    96: (m) => {
        const t = L(84);
        if (!(m & 4)) return box(0, 0, 0, 16, 3, 16, t);
        box(...[[0, 0, 13, 16, 16, 16], [0, 0, 0, 16, 16, 3], [13, 0, 0, 16, 16, 16], [0, 0, 0, 3, 16, 16]][m & 3], t);
    },
};

function rail(layer, m) {
    const heights = { 2: [1, 17, 17, 1], 3: [17, 1, 1, 17], 4: [17, 17, 1, 1], 5: [1, 1, 17, 17] }[m];
    carpet(layer, m === 1 || m === 2 || m === 3 ? 1 : 0, heights);
}

function piston(m, plate) {
    const f = PISTON[m & 7] ?? UP, extended = m & 8;
    along(f, 0, extended ? 12 : 16, 0, 16, (face) =>
        face === f ? L(extended ? 110 : plate) : face === OPPOSITE[f] ? L(109) : [L(108), pistonSide(f, face)]);
}

function door(m, lower, upper) {
    const turn = m & 4 ? m & 3 : ((m & 3) + 3) & 3;
    const t = L(m & 8 ? upper : lower);
    box(...[[0, 0, 0, 16, 16, 3], [13, 0, 0, 16, 16, 16], [0, 0, 13, 16, 16, 16], [0, 0, 0, 3, 16, 16]][turn], t);
}

function repeater(m, top, lamp) {
    const turns = m & 3;
    box(0, 0, 0, 16, 2, 16, (f) => (f === UP ? [L(top), 4 - turns] : L(5)), 1 << DOWN);
    // Two torches: one fixed, one moved by the delay
    const [dx, dz] = [[0, -1], [1, 0], [0, 1], [-1, 0]][turns];
    const delay = 1 - 2 * ((m >> 2) & 3);
    torch(L(lamp), 0, -3, 8 + dx * 5, 8 + dz * 5);
    torch(L(lamp), 0, -3, 8 + dx * delay, 8 + dz * delay);
}

function stairs(m, i, t) {
    box(0, 0, 0, 16, 8, 16, t, covered(i, 8));
    const hide = covered(i, 16) | (1 << DOWN);
    const part = [[8, 0, 16, 16], [0, 0, 8, 16], [0, 8, 16, 16], [0, 0, 16, 8]][m & 3];
    const open = [1 << WEST, 1 << EAST, 1 << NORTH, 1 << SOUTH][m & 3];
    box(part[0], 8, part[1], part[2], 16, part[3], t, hide & ~open);
}

// Which faces of a box as wide as its cell are against an opaque block
function covered(i, height) {
    let mask = 0;
    for (const f of [EAST, WEST, SOUTH, NORTH, DOWN]) if (cls[i + STEP[f]] === OPAQUE) mask |= 1 << f;
    if (height === 16 && cls[i + 1] === OPAQUE) mask |= 1 << UP;
    return mask;
}

// An upright box turned around the middle of the cell
function turned(c, s, x0, y0, z0, x1, y1, z1, layer) {
    const at = (x, y, z, u, v) => [8 + x * c - z * s, y, 8 + x * s + z * c, u, v];
    const w = x1 - x0, h = y1 - y0;
    quad(layer, 0.8, at(x0, y0, z1, 0, h), at(x1, y0, z1, w, h), at(x1, y1, z1, w, 0), at(x0, y1, z1, 0, 0), true);
    quad(layer, 0.8, at(x0, y0, z0, 0, h), at(x1, y0, z0, w, h), at(x1, y1, z0, w, 0), at(x0, y1, z0, 0, 0), true);
    quad(layer, 0.6, at(x0, y0, z0, 0, h), at(x0, y0, z1, 2, h), at(x0, y1, z1, 2, 0), at(x0, y1, z0, 0, 0), true);
    quad(layer, 0.6, at(x1, y0, z0, 0, h), at(x1, y0, z1, 2, h), at(x1, y1, z1, 2, 0), at(x1, y1, z0, 0, 0), true);
    quad(layer, 1, at(x0, y1, z0, 0, 0), at(x0, y1, z1, 0, 2), at(x1, y1, z1, w, 2), at(x1, y1, z0, w, 0), true);
}

function shapes(level, tileX, tileZ) {
    for (const i of found) {
        const x = Math.floor(i / SX) - 1, z = Math.floor((i % SX) / SZ) - 1, y = i & 127;
        if (x < 0 || z < 0 || x > 63 || z > 63) continue;
        const id = ids[i], m = aux[i] & 15;
        // A shape that keeps no light of its own is as bright as the air above it
        shine = Math.max(bright[i], y < H - 1 && cls[i + 1] !== OPAQUE && cls[i + 1] !== HIDDEN ? bright[i + 1] : 0);
        ox = x * 16; oy = y * 16; oz = z * 16;
        if (level === 0) SHAPES[id]?.(m, i, tileX * 64 + x, tileZ * 64 + z);
        else box(0, 0, 0, 16, COARSE_HEIGHT[id], 16, (f) => cubeLayer(id, m, f), covered(i, COARSE_HEIGHT[id]));
    }
}

// The highest thing in each column, for the camera
function tops() {
    const out = new Uint8Array(64 * 64);
    for (let x = 0; x < 64; x++) for (let z = 0; z < 64; z++) out[x * 64 + z] = topOf[(x + 1) * N + z + 1] + 1;
    return out;
}

async function load({ url, level, x, z, nether }) {
    const response = await fetch(url);
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const raw = new Uint8Array(await response.arrayBuffer());
    const size = Number(response.headers?.get("content-length")) || raw.length; // compressed, if the server says
    decode(raw);
    raw.buffer.transfer?.(0); // lets go of it now; collecting it can take the browser hundreds of megabytes
    const [low, high] = classify(level);
    if (high >= low) {
        cubes(level, low, high, L(nether ? 103 : 1));
        fluids(level, low, high);
        shapes(level, x, z);
    }
    return { solid: solid.take(), clear: clear.take(), tops: tops(), size };
}

// Everything after the download happens in one go, so downloads can overlap although the arrays above are shared
self.onmessage = async ({ data }) => {
    if (data.back) {
        if (spare.length < 12) spare.push(...data.back);
        return;
    }
    try {
        const r = await load(data);
        self.postMessage({ id: data.id, ...r }, [r.solid.data.buffer, r.clear.data.buffer, r.tops.buffer]);
    } catch (e) {
        solid.n = clear.n = 0;
        self.postMessage({ id: data.id, error: String(e?.message ?? e) });
    }
};
