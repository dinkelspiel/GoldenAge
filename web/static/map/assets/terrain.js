// Decides which tiles to show at which level, loads and forgets them. docs/MAP.md, "Drawing", has the reasoning.
import * as THREE from "three";
import { FRAMES, LAYER } from "./blocks.js";

const TOP = 5;
const MAX_QUADS = 1 << 16;
const BYTES_PER_QUAD = 48;
const keyOf = (level, x, z) => level * 2 ** 32 + (x + 32768) * 65536 + (z + 32768);

const vertexShader = `
precision highp float;
precision highp int;
in uvec3 data;
uniform mat4 modelViewMatrix, projectionMatrix;
uniform float frame;
out vec2 at;
out float shade;
out float away;
flat out float layer;
void main() {
    vec3 p = vec3(float(data.x & 2047u) - 16.0, float(data.y & 4095u), float((data.x >> 11) & 2047u) - 16.0);
    layer = float(data.x >> 22);
    if (layer >= ${LAYER.water}.0) layer += frame;
    shade = float((data.y >> 12) & 255u) / 255.0;
    at = vec2(float(int(data.z << 16) >> 16), float(int(data.z) >> 16)) / 16.0;
    vec4 view = modelViewMatrix * vec4(p, 1.0);
    away = length(view.xyz);
    gl_Position = projectionMatrix * view;
}`;

const fragmentShader = (clear) => `
precision highp float;
precision highp sampler2DArray;
in vec2 at;
in float shade;
in float away;
flat in float layer;
uniform sampler2DArray atlas;
uniform vec3 fogColour;
uniform float fogDensity;
out vec4 colour;
void main() {
    vec4 texel = texture(atlas, vec3(at, layer));
    ${clear ? "" : "if (texel.a < 0.5) discard;"}
    float fog = 1.0 - exp(-away * fogDensity);
    colour = vec4(mix(texel.rgb * shade, fogColour, fog), ${clear ? "mix(texel.a, 1.0, fog)" : "1.0"});
}`;

export class Terrain {
    constructor(renderer, scene, atlas, { budget }) {
        this.renderer = renderer;
        this.gl = renderer.getContext();
        this.budget = budget;
        this.group = new THREE.Group();
        this.group.updateMatrixWorld = () => {}; // tiles never move, and there are many
        scene.add(this.group);
        this.uniforms = {
            atlas: { value: atlas }, frame: { value: 0 }, fogColour: { value: new THREE.Color() }, fogDensity: { value: 0 },
        };
        const material = (clear) => new THREE.RawShaderMaterial({
            glslVersion: THREE.GLSL3, uniforms: this.uniforms, vertexShader, fragmentShader: fragmentShader(clear), transparent: clear,
            side: clear ? THREE.DoubleSide : THREE.FrontSide, forceSinglePass: true,
        });
        this.materials = { solid: material(false), clear: material(true) };
        const index = new Uint32Array(MAX_QUADS * 6);
        for (let q = 0; q < MAX_QUADS; q++) index.set([q * 4, q * 4 + 1, q * 4 + 2, q * 4, q * 4 + 2, q * 4 + 3], q * 6);
        this.index = new THREE.BufferAttribute(index, 1);

        this.workers = Array.from({ length: Math.max(2, Math.min(4, (navigator.hardwareConcurrency || 4) - 1)) }, () => {
            const worker = new Worker(new URL("./mesher.js", import.meta.url), { type: "module" });
            worker.busy = 0;
            worker.onmessage = ({ data }) => this.arrived(worker, data);
            return worker;
        });
        this.nextId = 1;
        this.waiting = new Map();
        this.ready = [];
        this.manifest = new Map();
        this.tiles = new Map(); // key -> loaded tile
        this.failed = new Map(); // key -> { until, tries }
        this.scale = 1;
        this.bytes = this.downloaded = this.now = 0;
        this.drawn = [];
        this.frustum = new THREE.Frustum();
        this.matrix = new THREE.Matrix4();
        this.box = new THREE.Box3();
        this.complete = false;
        this.onmissing = () => {};
    }

    // Starts on another world, or on another copy of the same
    async open(world) {
        const generation = (this.generation = (this.generation ?? 0) + 1);
        const response = await fetch(`/api/map/worlds/${world}/manifest`);
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        const buffer = await response.arrayBuffer();
        if (generation !== this.generation) return false;
        const view = new DataView(buffer);
        if (view.getUint8(0) !== 1) throw new Error("unknown manifest version");
        if (world !== this.world) this.clear();
        this.world = world;
        const manifest = new Map();
        for (let i = 0, n = view.getUint32(1, true); i < n; i++) {
            const o = 5 + i * 11;
            const level = view.getUint8(o), x = view.getInt16(o + 1, true), z = view.getInt16(o + 3, true);
            manifest.set(keyOf(level, x, z), {
                level, x, z, minY: view.getUint8(o + 5), maxY: view.getUint8(o + 6), hash: view.getUint32(o + 7, true),
            });
        }
        this.manifest = manifest;
        this.failed.clear();
        for (const [key, tile] of this.tiles) if (!manifest.has(key)) this.drop(key, tile);
        this.survey();
        return true;
    }

    // Changes from the live connection: [level, x, z, minY, maxY, hash], or only the first three when the tile is gone
    update(world, tiles) {
        if (world !== this.world) return;
        for (const [level, x, z, minY, maxY, hash] of tiles) {
            const key = keyOf(level, x, z);
            this.failed.delete(key);
            if (hash === undefined) {
                this.manifest.delete(key);
                const tile = this.tiles.get(key);
                if (tile) this.drop(key, tile);
            } else this.manifest.set(key, { level, x, z, minY, maxY, hash });
        }
        this.survey();
    }

    survey() {
        this.roots = [];
        const bounds = { minX: Infinity, maxX: -Infinity, minZ: Infinity, maxZ: -Infinity, maxY: 0 };
        for (const entry of this.manifest.values()) {
            if (entry.level === TOP) this.roots.push(entry);
            if (entry.level === 0) {
                bounds.minX = Math.min(bounds.minX, entry.x * 64);
                bounds.maxX = Math.max(bounds.maxX, entry.x * 64 + 64);
                bounds.minZ = Math.min(bounds.minZ, entry.z * 64);
                bounds.maxZ = Math.max(bounds.maxZ, entry.z * 64 + 64);
                bounds.maxY = Math.max(bounds.maxY, entry.maxY);
            }
        }
        this.bounds = this.roots.length ? bounds : null;
        this.mainland = this.bounds && this.largest(bounds);
    }

    // The bounds of the largest piece of land. One player who went far away would otherwise make the whole world a speck
    // in the overview. Pieces less than two tiles apart, 4096 blocks, belong together.
    largest({ maxY }) {
        const left = new Map(this.roots.map((r) => [keyOf(TOP, r.x, r.z), r]));
        let best = [];
        for (const [key, root] of left) {
            left.delete(key);
            const piece = [root];
            for (const { x, z } of piece) {
                for (let dx = -3; dx <= 3; dx++) {
                    for (let dz = -3; dz <= 3; dz++) {
                        const near = left.get(keyOf(TOP, x + dx, z + dz));
                        if (near && left.delete(keyOf(TOP, x + dx, z + dz))) piece.push(near);
                    }
                }
            }
            if (piece.length > best.length) best = piece;
        }
        const inside = new Set(best.map((r) => keyOf(TOP, r.x, r.z)));
        const land = { minX: Infinity, maxX: -Infinity, minZ: Infinity, maxZ: -Infinity, maxY };
        for (const { level, x, z } of this.manifest.values()) {
            if (level !== 0 || !inside.has(keyOf(TOP, x >> TOP, z >> TOP))) continue;
            land.minX = Math.min(land.minX, x * 64);
            land.maxX = Math.max(land.maxX, x * 64 + 64);
            land.minZ = Math.min(land.minZ, z * 64);
            land.maxZ = Math.max(land.maxZ, z * 64 + 64);
        }
        return land;
    }

    clear() {
        for (const [key, tile] of this.tiles) this.drop(key, tile);
        for (const job of this.waiting.values()) job.cancelled = true;
        for (const { job } of this.ready) job.cancelled = true;
        this.manifest = new Map();
        this.roots = [];
        this.bounds = this.mainland = null;
        this.drawn = [];
        this.complete = false;
    }

    arrived(worker, data) {
        worker.busy--;
        const job = this.waiting.get(data.id);
        this.waiting.delete(data.id);
        if (job.cancelled) {
            if (!data.error) this.giveBack(worker, data);
            return;
        }
        if (data.error) {
            job.entry.loading = false;
            const tries = (this.failed.get(job.key)?.tries ?? 0) + 1;
            this.failed.set(job.key, { tries, until: performance.now() + Math.min(30000, 500 * 2 ** tries) });
            if (data.error === "HTTP 404") this.onmissing();
            return;
        }
        this.downloaded += data.size;
        this.ready.push({ job, data, worker });
    }

    giveBack(worker, { solid, clear }) {
        worker.postMessage({ back: [solid.data, clear.data] }, [solid.data.buffer, clear.data.buffer]);
    }

    // Hands meshes to the graphics card, a few megabytes per frame so that it doesn't stutter
    upload() {
        let room = 4e6;
        while (this.ready.length && room > 0) {
            const { job, data, worker } = this.ready.shift();
            const { entry, key } = job;
            entry.loading = false;
            if (job.cancelled || !this.manifest.has(key)) {
                this.giveBack(worker, data);
                continue;
            }
            const old = this.tiles.get(key);
            if (old) this.drop(key, old);
            const tile = { entry, hash: job.hash, tops: data.tops, meshes: [], buffers: [], bytes: 0, used: this.now };
            this.build(tile, data.solid, "solid");
            this.build(tile, data.clear, "clear");
            this.giveBack(worker, data);
            this.tiles.set(key, tile);
            this.failed.delete(key);
            this.bytes += tile.bytes;
            room -= tile.bytes;
        }
    }

    build(tile, { data, length }, kind) {
        const { gl } = this, { level, x, z, maxY } = tile.entry, cell = 1 << level;
        const quads = length / 12;
        for (let from = 0; from < quads; from += MAX_QUADS) {
            const count = Math.min(MAX_QUADS, quads - from);
            const buffer = gl.createBuffer();
            gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
            gl.bufferData(gl.ARRAY_BUFFER, data.subarray(from * 12, (from + count) * 12), gl.STATIC_DRAW);
            gl.bindBuffer(gl.ARRAY_BUFFER, null);
            const geometry = new THREE.BufferGeometry();
            geometry.setAttribute("data", new THREE.GLBufferAttribute(buffer, gl.UNSIGNED_INT, 3, 4, count * 4));
            geometry.setIndex(this.index);
            geometry.setDrawRange(0, count * 6);
            geometry.boundingSphere = new THREE.Sphere(new THREE.Vector3(512, maxY * 16, 512), 1024);
            const mesh = new THREE.Mesh(geometry, this.materials[kind]);
            mesh.position.set(x * 64 * cell, 0, z * 64 * cell);
            mesh.scale.set(cell / 16, 1 / 16, cell / 16);
            mesh.updateMatrix();
            mesh.matrixWorld.copy(mesh.matrix);
            mesh.matrixAutoUpdate = mesh.frustumCulled = mesh.visible = false;
            mesh.renderOrder = kind === "clear" ? 2 : 0;
            this.group.add(mesh);
            tile.meshes.push(mesh);
            tile.buffers.push(buffer);
            tile.bytes += count * BYTES_PER_QUAD;
        }
    }

    drop(key, tile) {
        for (const mesh of tile.meshes) {
            this.group.remove(mesh);
            mesh.geometry.setIndex(null); // shared, so it has to survive
            mesh.geometry.dispose();
        }
        for (const buffer of tile.buffers) this.gl.deleteBuffer(buffer);
        this.bytes -= tile.bytes;
        this.tiles.delete(key);
    }

    frame(camera, height, pixels, time) {
        this.now = time;
        this.uniforms.frame.value = Math.floor(time / 110) % FRAMES;
        this.upload();
        if (!this.bounds) return;
        this.frustum.setFromProjectionMatrix(this.matrix.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse));
        // Width on the screen of one block at distance 1, over the width a cell may have
        this.detail = height / (2 * Math.tan((camera.fov * Math.PI) / 360)) / (pixels * this.scale);
        this.eye = camera.position;
        this.wanted = [];
        this.pending = 0;
        const drawn = [];
        for (const root of this.roots) this.visit(root, true, drawn);
        for (const tile of this.drawn) tile.shown = false;
        for (const tile of drawn) tile.shown = true;
        for (const tile of this.drawn) if (!tile.shown) for (const mesh of tile.meshes) mesh.visible = false;
        for (const tile of drawn) for (const mesh of tile.meshes) mesh.visible = true;
        this.drawn = drawn;
        this.request();
        this.evict();
        this.complete = this.pending === 0;
    }

    // Returns whether the ground below this entry can be drawn without holes, and adds what to draw to `out`
    visit(entry, parentVisible, out) {
        const { level, x, z } = entry, width = 64 << level;
        const box = this.box;
        box.min.set(x * width, 0, z * width);
        box.max.set(x * width + width, entry.maxY + 1, z * width + width);
        const visible = parentVisible && this.frustum.intersectsBox(box);
        const away = Math.max(1, box.distanceToPoint(this.eye));
        const size = ((1 << level) * this.detail) / away;
        const tile = this.need(entry, size, visible, parentVisible);
        const split = level > 0 && visible && size > 1;
        if (split || !tile) {
            const children = [];
            let covered = level > 0;
            for (let i = 0; i < 4 && level > 0; i++) {
                const child = this.manifest.get(keyOf(level - 1, x * 2 + (i & 1), z * 2 + (i >> 1)));
                if (!child) continue;
                if (split) covered = this.visit(child, visible, children) && covered;
                else covered = covered && this.stand(child, visible, children);
            }
            if (covered) {
                out.push(...children);
                return true;
            }
        }
        if (!tile) return false;
        if (visible) out.push(tile);
        return true;
    }

    // While a coarser tile is on its way, finer ones that happen to be here take its place
    stand(entry, visible, out) {
        const tile = this.tiles.get(keyOf(entry.level, entry.x, entry.z));
        if (tile) {
            tile.used = this.now;
            if (visible) out.push(tile);
            return true;
        }
        if (entry.level === 0) return false;
        for (let i = 0; i < 4; i++) {
            const child = this.manifest.get(keyOf(entry.level - 1, entry.x * 2 + (i & 1), entry.z * 2 + (i >> 1)));
            if (child && !this.stand(child, visible, out)) return false;
        }
        return true;
    }

    need(entry, size, visible, near) {
        const key = keyOf(entry.level, entry.x, entry.z);
        const tile = this.tiles.get(key);
        if (tile) tile.used = this.now;
        if (!tile || tile.hash !== entry.hash) {
            if (near) this.pending++;
            if (!entry.loading) this.wanted.push({ key, entry, priority: (entry.level === TOP ? 1e6 : visible ? 1e3 : 1) * size });
        }
        return tile;
    }

    request() {
        const most = 5;
        if (!this.wanted.length || this.ready.length > 24) return;
        this.wanted.sort((a, b) => b.priority - a.priority);
        for (const { key, entry } of this.wanted) {
            if (this.failed.get(key)?.until > this.now) continue;
            const worker = this.workers.reduce((a, b) => (b.busy < a.busy ? b : a));
            if (worker.busy >= most) return;
            entry.loading = true;
            worker.busy++;
            const id = this.nextId++;
            this.waiting.set(id, { key, entry, hash: entry.hash });
            worker.postMessage({
                id, level: entry.level, x: entry.x, z: entry.z, nether: this.world === "nether",
                url: `/api/map/worlds/${this.world}/tiles/${entry.level}/${entry.x}/${entry.z}?v=${entry.hash.toString(16).padStart(8, "0")}`,
            });
        }
    }

    evict() {
        if (this.now < (this.swept ?? 0) + 250 && this.bytes < this.budget) return;
        this.swept = this.now;
        const room = this.bytes > this.budget ? this.budget * 0.95 : this.budget;
        const old = [];
        for (const [key, tile] of this.tiles) if (tile.used !== this.now && !tile.shown) old.push([key, tile]);
        old.sort((a, b) => a[1].used - b[1].used);
        for (const [key, tile] of old) {
            if (this.bytes < room && this.now - tile.used < 60000) break;
            this.drop(key, tile);
        }
        // What is on the screen alone is too much: settle for less detail
        if (this.bytes > this.budget) this.scale = Math.min(4, this.scale * 1.01);
        else if (this.scale > 1 && this.bytes < this.budget * 0.6) this.scale = Math.max(1, this.scale * 0.998);
    }

    // Height of the highest block at a place, from the finest tile that is loaded
    height(x, z) {
        for (let level = 0; level <= TOP; level++) {
            const width = 64 << level;
            const tx = Math.floor(x / width), tz = Math.floor(z / width);
            const tile = this.tiles.get(keyOf(level, tx, tz));
            if (tile) return tile.tops[Math.floor((x - tx * width) >> level) * 64 + Math.floor((z - tz * width) >> level)];
        }
        return 0;
    }

    // Where a ray meets the ground, or null
    hit(from, direction, reach = 30000) {
        let before = 0;
        const top = 128;
        let t = 0;
        if (from.y > top) {
            if (direction.y >= 0) return null;
            t = before = (top - from.y) / direction.y;
        }
        const below = (t) => {
            const y = from.y + direction.y * t;
            return y < 0 || y <= this.height(from.x + direction.x * t, from.z + direction.z * t);
        };
        for (let i = 0; i < 2000 && t < reach; i++) {
            if (below(t)) {
                for (let k = 0; k < 12; k++) {
                    const mid = (before + t) / 2;
                    if (below(mid)) t = mid;
                    else before = mid;
                }
                return new THREE.Vector3().copy(direction).multiplyScalar(t).add(from);
            }
            if (direction.y > 0 && from.y + direction.y * t > top) return null;
            before = t;
            t += Math.max(0.25, t * 0.004);
        }
        return null;
    }
}
