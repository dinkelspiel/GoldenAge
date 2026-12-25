// The interface of the map: worlds, players, states. Drawing is in engine.js.
import Alpine from "alpinejs";
import * as THREE from "three";
import { Engine } from "./engine.js";

const wait = (ms) => new Promise((done) => setTimeout(done, ms));

// Not in Alpine's state, which would wrap everything in proxies
let engine = null;

Alpine.data("map", () => ({
    phase: "loading", // loading, ready, unreachable, unsupported, lost
    worlds: [],
    current: null,
    settled: false, // the first view is complete
    share: 0, // of the first view
    players: [],
    online: null, // whether the game server is connected; null is not known yet
    live: "connecting", // connecting, open, lost
    following: null,
    place: "",
    listed: matchMedia("(min-width: 48rem)").matches,

    async init() {
        const { world, pose } = this.address();
        this.pose = pose;
        for (let pause = 1000; ; pause = Math.min(15000, pause * 1.6)) {
            try {
                await this.survey();
                break;
            } catch {
                this.phase = "unreachable";
                await wait(pause);
            }
        }
        try {
            engine = await Engine.start(this.$refs.canvas, this.textures);
        } catch (e) {
            console.error(e);
            this.phase = "unsupported";
            return;
        }
        engine.onlost = () => (this.phase = "lost");
        engine.onframe = (now) => this.frame(now);
        engine.controls.onuser = () => (this.following = null);
        engine.terrain.onmissing = () => this.refresh();
        window.goldenageMap = engine; // for the console
        this.phase = "ready";
        this.connect();
        await this.go(this.worlds.some((w) => w.id === world) ? world : this.worlds[0]?.id);
        addEventListener("hashchange", () => {
            const { world, pose } = this.address();
            this.pose = pose;
            if (pose && world === engine.world) {
                this.stop();
                engine.controls.fly(pose);
                this.pose = undefined;
            } else if (this.worlds.some((w) => w.id === world)) this.go(world);
        });
    },

    async survey() {
        const response = await fetch("/api/map");
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        const { textures, worlds } = await response.json();
        this.textures = textures;
        this.worlds = worlds ?? [];
    },

    get world() {
        return this.worlds.find((w) => w.id === this.current);
    },

    // What covers the screen, if anything
    get cover() {
        if (this.phase !== "ready") return this.phase;
        if (!this.world) return this.worlds.length ? "loading" : "empty";
        if (this.world.state !== "ready") return this.world.state === "loading" ? "building" : this.world.state;
        return null;
    },

    async go(id) {
        if (!id) return;
        this.current = id;
        this.settled = false;
        this.share = 0;
        await this.open();
    },

    // Fetches the list of tiles of the current world; tries again until it works
    async open() {
        const id = this.current;
        for (let pause = 1000; this.current === id && this.world?.state === "ready"; pause = Math.min(15000, pause * 1.6)) {
            try {
                // The view of a link waits until its world can be shown
                await engine.show(id, this.pose);
                if (engine.world !== id) return;
                this.pose = undefined;
                this.place_players();
                return;
            } catch (e) {
                console.warn("map:", e);
                await wait(pause);
            }
        }
    },

    // After a gap in the connection: changes may have been missed
    async refresh() {
        if (this.refreshing) return;
        this.refreshing = true;
        try {
            await this.survey();
            await this.open();
        } catch {
            // The live connection will try again
        } finally {
            await wait(3000);
            this.refreshing = false;
        }
    },

    connect(tries = 0) {
        const url = new URL("/api/map/live", location.href);
        url.protocol = url.protocol.replace("http", "ws");
        const socket = new WebSocket(url);
        let opened = false;
        socket.onopen = () => {
            opened = true;
            this.live = "open";
            if (this.connected) this.refresh();
            this.connected = true;
        };
        socket.onmessage = ({ data }) => this.message(JSON.parse(data));
        socket.onclose = async () => {
            this.live = "lost";
            this.message({ type: "players", online: null, players: [] });
            const next = opened ? 0 : tries + 1;
            await wait(Math.min(15000, 1000 * 1.6 ** next) * (0.8 + Math.random() * 0.4));
            this.connect(next);
        };
    },

    message(m) {
        if (m.type === "players") {
            this.online = m.online;
            this.players = m.players.toSorted((a, b) => a.name.localeCompare(b.name));
            this.place_players();
            if (this.following && !this.players.some((p) => p.name === this.following && p.world === this.current)) this.stop();
        } else if (m.type === "tiles") engine.terrain.update(m.world, m.tiles);
        else if (m.type === "world") {
            const world = this.worlds.find((w) => w.id === m.world);
            if (!world) return;
            const before = world.state;
            Object.assign(world, { state: m.state, progress: m.progress });
            if (m.world === this.current && m.state === "ready" && before !== "ready") this.go(this.current);
        }
    },

    place_players() {
        if (engine.world) engine.players.update(Alpine.raw(this.players).filter((p) => p.world === engine.world), performance.now());
    },

    get here() {
        return this.players.filter((p) => p.world === this.current);
    },

    // Where a player is, if not in the world on the screen
    elsewhere(player) {
        if (player.world === this.current) return "";
        return this.worlds.find((w) => w.id === player.world)?.name ?? "Another world";
    },

    reachable(player) {
        return this.worlds.some((w) => w.id === player.world && w.state === "ready");
    },

    async visit(player) {
        if (!this.reachable(player)) return;
        if (player.world !== this.current) await this.go(player.world);
        this.place_players();
        if (engine.visit(player.name)) this.following = player.name;
        if (!matchMedia("(min-width: 48rem)").matches) this.listed = false;
    },

    stop() {
        this.following = null;
        engine.controls.follow = engine.controls.onarrive = null;
    },

    overview() {
        this.stop();
        engine.overview();
    },

    // One step, for keyboards and screen readers. A pointer holds the button down instead.
    zoom(factor) {
        this.stop();
        engine.controls.user();
        engine.controls.zoom(factor);
    },

    hold(direction) {
        engine.controls.user();
        engine.controls.held.add(direction);
    },

    release() {
        engine?.controls.held.clear();
    },

    frame(now) {
        const { terrain, controls } = engine;
        for (const label of this.$refs.labels.children) {
            const at = label.dataset?.name && engine.players.position(label.dataset.name);
            if (!at) continue;
            at.y += 2.25;
            const spot = engine.project(at);
            label.hidden = !spot;
            if (spot) label.style.transform = `translate(${spot[0].toFixed(1)}px, ${spot[1].toFixed(1)}px) translate(-50%, -100%)`;
        }
        this.$refs.needle.style.transform = `rotate(${-controls.pose.yaw}rad)`;
        if (!this.settled && terrain.bounds) {
            const loaded = terrain.drawn.length, share = loaded / Math.max(1, loaded + terrain.pending);
            if (Math.abs(share - this.share) > 0.01) this.share = Math.max(this.share, share);
            if (terrain.complete && terrain.world === this.current) {
                this.settled = true;
                performance.measure("first view", { start: 0 });
            }
        }
        if (now - (this.told ?? 0) < 150) return;
        this.told = now;
        const at = engine.pointed();
        this.place = at ? `${Math.floor(at.x)}, ${Math.max(0, Math.ceil(at.y) - 1)}, ${Math.floor(at.z)}` : "";
        this.remember(controls.goal);
    },

    // The address holds the view, so that a link to a place can be shared
    remember({ at, yaw, pitch }) {
        if (!terrainReady()) return;
        const hash = "#" + [this.current, ...[at.x, at.y, at.z].map((v) => v.toFixed(1)), ...[yaw, pitch].map((v) => ((v * 180) / Math.PI).toFixed(1))].join("/");
        if (hash === this.last) return (this.last === this.written ? null : this.write(hash));
        this.last = hash;
    },

    write(hash) {
        this.written = hash;
        history.replaceState(null, "", hash);
    },

    address() {
        const [world, ...numbers] = location.hash.slice(1).split("/");
        const [x, y, z, yaw, pitch] = numbers.map(Number);
        const pose = numbers.length === 5 && [x, y, z, yaw, pitch].every(Number.isFinite)
            ? { at: new THREE.Vector3(x, y, z), yaw: (yaw * Math.PI) / 180, pitch: (Math.max(-89, Math.min(80, pitch)) * Math.PI) / 180 }
            : undefined;
        return { world, pose };
    },
}));

const terrainReady = () => engine.terrain.bounds && engine.world === engine.terrain.world;

Alpine.start();
