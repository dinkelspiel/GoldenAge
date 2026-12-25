// Everything drawn on the canvas. app.js is the interface around it.
import * as THREE from "three";
import { Controls, lookAlong } from "./camera.js";
import { Players } from "./players.js";
import { Sky } from "./sky.js";
import { Terrain } from "./terrain.js";
import { buildTextures } from "./textures.js";

export class Engine {
    static async start(canvas, textures) {
        const engine = new Engine(canvas, textures, await buildTextures(textures));
        await Promise.all([engine.sky.ready, engine.players.ready]);
        return engine;
    }

    constructor(canvas, textures, atlas) {
        const small = matchMedia("(pointer: coarse)").matches; // phones and tablets
        this.canvas = canvas;
        this.renderer = new THREE.WebGLRenderer({ canvas, antialias: true, powerPreference: "high-performance" });
        this.renderer.outputColorSpace = THREE.LinearSRGBColorSpace;
        this.renderer.info.autoReset = true;
        this.most = Math.min(window.devicePixelRatio || 1, small ? 2 : 1.5);
        this.ratio = this.most;
        this.pixels = small ? 4 : 3; // how wide a cell may be on the screen before it is split
        this.scene = new THREE.Scene();
        this.scene.matrixWorldAutoUpdate = true;
        this.camera = new THREE.PerspectiveCamera(60, 1, 1, 40000);
        this.sky = new Sky(this.scene, textures);
        this.terrain = new Terrain(this.renderer, this.scene, atlas, { budget: (small ? 128 : 320) * 1e6 });
        this.players = new Players(this.scene, textures);
        this.controls = new Controls(this.camera, canvas, this.terrain);
        this.poses = {};
        this.slow = 0;
        this.onframe = () => {};
        new ResizeObserver(() => this.resize()).observe(canvas);
        this.resize();
        canvas.addEventListener("webglcontextlost", (e) => {
            e.preventDefault();
            this.onlost?.();
        });
        this.last = performance.now();
        this.renderer.setAnimationLoop((now) => this.frame(now));
    }

    resize() {
        const { clientWidth: w, clientHeight: h } = this.canvas;
        if (!w || !h) return;
        this.renderer.setPixelRatio(this.ratio);
        this.renderer.setSize(w, h, false);
        this.camera.aspect = w / h;
        // Upright screens get a wider view, or everything would be far away
        this.camera.fov = w < h ? 70 : 60;
        this.camera.updateProjectionMatrix();
    }

    async show(world, pose) {
        if (this.world && this.world !== world) {
            const { at, yaw, pitch } = this.controls.goal;
            this.poses[this.world] = { at: at.clone(), yaw, pitch };
        }
        const other = this.world !== world;
        if (other) this.players.update([], 0);
        if (!(await this.terrain.open(world))) return;
        this.world = world;
        this.sky.show(world, this.terrain);
        if (!this.terrain.bounds) return;
        const overview = this.controls.overview(this.terrain.mainland);
        if (other) this.controls.set(pose ?? this.poses[world] ?? overview);
    }

    overview() {
        if (this.terrain.bounds) this.controls.fly(this.controls.overview(this.terrain.mainland), undefined);
    }

    // Flies to a player and stays with them until the camera is moved by hand
    visit(name, again = false) {
        const away = 14;
        let last = this.players.position(name);
        if (!last) return false;
        const { yaw, pitch } = this.sight(last, away);
        this.controls.follow = { last, where: () => this.players.position(name) };
        this.controls.fly(() => {
            last = this.players.position(name) ?? last;
            if (this.controls.follow) this.controls.follow.last = last.clone();
            const focus = last.clone();
            focus.y += 1.4;
            return { at: focus.addScaledVector(lookAlong(yaw, pitch), -away), yaw, pitch };
        }, away);
        // On arrival the ground is known in detail, and may turn out to be in the way
        if (!again) this.controls.onarrive = () => this.sight(last, away).yaw === yaw || this.visit(name, true);
        return true;
    }

    // A direction from which a place isn't behind a hill, as close as possible to the present one
    sight(place, away) {
        const now = this.controls.pose.yaw, eye = place.clone();
        eye.y += 1.6;
        for (const pitch of [-0.5, -0.9, -1.3]) {
            for (const turn of [0, 0.5, -0.5, 1, -1, 1.7, -1.7, 2.4, -2.4, Math.PI]) {
                if (!this.terrain.hit(eye, lookAlong(now + turn, pitch).negate(), away)) return { yaw: now + turn, pitch };
            }
        }
        return { yaw: now, pitch: -0.5 }; // below the ground
    }

    // Where something in the world is on the screen, in CSS pixels
    project(at) {
        const v = at.clone().project(this.camera);
        if (v.z > 1 || Math.abs(v.x) > 1.1 || Math.abs(v.y) > 1.1) return null;
        return [((v.x + 1) / 2) * this.canvas.clientWidth, ((1 - v.y) / 2) * this.canvas.clientHeight];
    }

    // The block under the pointer, or in the middle of the screen
    pointed() {
        const spot = this.controls.pointer ?? new THREE.Vector2();
        return this.terrain.hit(this.camera.position, this.controls.through(spot, this.controls.pose));
    }

    frame(now) {
        const passed = now - this.last;
        this.last = now;
        const dt = Math.min(0.1, passed / 1000);
        this.controls.frame(dt);
        this.players.frame(now, dt);
        this.terrain.frame(this.camera, this.canvas.clientHeight, this.pixels, now);
        this.sky.frame(this.camera, this.terrain, now / 1000);
        this.renderer.render(this.scene, this.camera);
        this.adapt(passed);
        this.onframe(now);
    }

    // Fewer pixels when the graphics card can't keep up
    adapt(passed) {
        if (passed > 200) return;
        this.slow += ((passed > 22 ? 1 : 0) - this.slow) * 0.02;
        if (this.slow > 0.6 && this.ratio > 0.75) {
            this.ratio = Math.max(0.75, this.ratio * 0.8);
            this.slow = 0;
            this.resize();
        }
    }

    stats() {
        const { terrain, renderer, ratio } = this;
        return {
            tiles: terrain.tiles.size, drawn: terrain.drawn.length, levels: terrain.drawn.reduce((n, t) => (n[t.entry.level]++, n), [0, 0, 0, 0, 0, 0]),
            meshes: terrain.bytes, downloaded: terrain.downloaded, complete: terrain.complete, pending: terrain.pending, scale: terrain.scale,
            triangles: renderer.info.render.triangles, calls: renderer.info.render.calls, ratio,
        };
    }
}
