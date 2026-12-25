// Moves the camera with mouse, touch and keyboard. A pose is where the camera is and where it looks:
// yaw 0 is north (-z) and grows clockwise, pitch is negative downwards.
import * as THREE from "three";

const UP = new THREE.Vector3(0, 1, 0);
const { clamp } = THREE.MathUtils;
const RAD = Math.PI / 180;
export const lookAlong = (yaw, pitch) =>
    new THREE.Vector3(Math.cos(pitch) * Math.sin(yaw), Math.sin(pitch), -Math.cos(pitch) * Math.cos(yaw));

const KEYS = {
    KeyW: "forward", ArrowUp: "forward", KeyS: "back", ArrowDown: "back", KeyA: "left", ArrowLeft: "left", KeyD: "right",
    ArrowRight: "right", KeyQ: "turnLeft", KeyE: "turnRight", KeyR: "tiltUp", KeyF: "tiltDown",
};
// Letters go by their place on the keyboard, signs by what is printed on them
const SIGNS = { "+": "closer", "=": "closer", "-": "away", "\u2212": "away" };

export class Controls {
    constructor(camera, element, terrain) {
        this.camera = camera;
        this.element = element;
        this.terrain = terrain;
        this.pose = { at: new THREE.Vector3(0, 200, 0), yaw: 0, pitch: -1 };
        this.goal = { at: this.pose.at.clone(), yaw: 0, pitch: -1 };
        this.pointers = new Map();
        this.keys = new Map(); // key -> what it does
        this.held = new Set(); // directions held down on buttons in the interface
        this.pointer = null;
        this.calm = matchMedia("(prefers-reduced-motion: reduce)");
        this.limit = 10000;
        this.onuser = () => {};
        const on = (target, type, f, options) => target.addEventListener(type, f, options);
        on(element, "pointerdown", (e) => this.down(e));
        on(element, "pointermove", (e) => this.move(e));
        for (const type of ["pointerup", "pointercancel"]) on(element, type, (e) => this.up(e));
        on(element, "pointerleave", () => (this.pointer = null));
        on(element, "contextmenu", (e) => e.preventDefault());
        on(element, "wheel", (e) => {
            e.preventDefault();
            const lines = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? 400 : 1;
            this.user();
            this.zoom(Math.exp(clamp(e.deltaY * lines, -240, 240) * (e.ctrlKey ? 0.008 : 0.0016)), this.spot(e));
        }, { passive: false });
        on(element, "dblclick", (e) => {
            this.user();
            this.zoom(0.4, this.spot(e));
        });
        on(window, "keydown", (e) => {
            if (e.ctrlKey || e.metaKey || e.altKey || e.target.closest?.("input, textarea, select, dialog[open]")) return;
            const action = SIGNS[e.key] ?? KEYS[e.code];
            if (!action) return;
            e.preventDefault();
            this.keys.set(e.code, action);
            this.fast = e.shiftKey;
            this.user();
        });
        on(window, "keyup", (e) => {
            this.keys.delete(e.code);
            this.fast = e.shiftKey;
        });
        on(window, "blur", () => this.keys.clear());
    }

    user() {
        this.flight = this.onarrive = null;
        this.follow = null;
        this.onuser();
    }

    spot(e) {
        const r = this.element.getBoundingClientRect();
        return new THREE.Vector2(((e.clientX - r.left) / r.width) * 2 - 1, 1 - ((e.clientY - r.top) / r.height) * 2);
    }

    // The ray through a place on the screen, from where the camera is going to be
    through(spot, pose = this.goal) {
        const c = this.camera, t = Math.tan((c.fov * RAD) / 2);
        const direction = new THREE.Vector3(spot.x * t * c.aspect, spot.y * t, -1).normalize();
        return direction.applyEuler(new THREE.Euler(pose.pitch, -pose.yaw, 0, "YXZ"));
    }

    // What is at a place on the screen, or a point some way ahead if that is the sky
    target(spot) {
        const direction = this.through(spot);
        const hit = this.terrain.hit(this.goal.at, direction);
        if (hit) return hit;
        if (direction.y < -0.02) return direction.multiplyScalar((60 - this.goal.at.y) / direction.y).add(this.goal.at);
        return direction.multiplyScalar(this.clearance() * 2 + 10).add(this.goal.at);
    }

    clearance(at = this.goal.at) {
        return Math.max(1, at.y - this.terrain.height(at.x, at.z));
    }

    down(e) {
        document.activeElement?.blur(); // or the arrow keys would go to a button
        this.element.setPointerCapture(e.pointerId);
        this.user();
        this.pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
        this.gesture = null;
        const spot = this.spot(e);
        this.pivot = null;
        if (this.pointers.size === 1) {
            this.turning = e.pointerType === "mouse" && (e.button !== 0 || e.shiftKey);
            if (this.turning) {
                // Near the ground one looks around, further away the world turns
                const centre = this.terrain.hit(this.goal.at, lookAlong(this.goal.yaw, this.goal.pitch));
                if (centre && this.goal.pitch < -0.2 && centre.distanceTo(this.goal.at) > 30) this.pivot = centre;
            } else this.grab(spot);
        }
    }

    grab(spot) {
        const hit = this.terrain.hit(this.goal.at, this.through(spot));
        this.grabbed = hit ?? (this.through(spot).y < -0.05 ? this.target(spot) : null);
    }

    move(e) {
        this.pointer = this.spot(e);
        const last = this.pointers.get(e.pointerId);
        if (!last) return;
        const dx = e.clientX - last.x, dy = e.clientY - last.y;
        if (this.pointers.size === 2) {
            const before = this.two();
            last.x = e.clientX;
            last.y = e.clientY;
            this.pinch(before, this.two());
            return;
        }
        last.x = e.clientX;
        last.y = e.clientY;
        if (this.turning) this.turn(dx * 0.005, -dy * 0.005, this.pivot);
        else if (this.grabbed) this.pan(this.spot(e));
        else this.turn(-dx * 0.004, dy * 0.004, null);
    }

    up(e) {
        if (!this.pointers.delete(e.pointerId)) return;
        this.gesture = null;
        const [left] = this.pointers.values();
        if (left) this.grab(this.spot({ clientX: left.x, clientY: left.y }));
    }

    // Keeps the grabbed piece of ground under the pointer
    pan(spot) {
        const direction = this.through(spot);
        direction.y = Math.min(direction.y, -0.06);
        const { at } = this.goal;
        const under = direction.multiplyScalar((this.grabbed.y - at.y) / direction.y);
        const step = new THREE.Vector3(this.grabbed.x - at.x - under.x, 0, this.grabbed.z - at.z - under.z);
        at.add(step.clampLength(0, 4 * this.clearance() + 200));
    }

    two() {
        const [a, b] = this.pointers.values();
        return { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2, size: Math.hypot(a.x - b.x, a.y - b.y), angle: Math.atan2(b.y - a.y, b.x - a.x) };
    }

    // Two fingers: apart or together zooms, twisting turns, both up or down tilts
    pinch(before, now) {
        this.gesture ??= { start: before, kind: null };
        const { start } = this.gesture;
        if (!this.gesture.kind) {
            const spread = Math.abs(now.size - start.size), slide = Math.abs(now.y - start.y), twist = Math.abs(now.angle - start.angle) * now.size * 0.5;
            if (Math.max(spread, slide, twist) < 8) return;
            this.gesture.kind = slide > spread * 1.5 && slide > twist * 1.5 ? "tilt" : "pinch";
            before = start;
        }
        if (this.gesture.kind === "tilt") {
            this.turn(0, (now.y - before.y) * -0.006, this.centre());
            return;
        }
        const middle = this.spot({ clientX: now.x, clientY: now.y });
        const point = this.target(this.spot({ clientX: before.x, clientY: before.y }));
        this.zoom(before.size / Math.max(1, now.size), null, point);
        let twist = now.angle - before.angle;
        twist -= Math.round(twist / (2 * Math.PI)) * 2 * Math.PI;
        const { at } = this.goal;
        at.sub(point).applyAxisAngle(UP, twist).add(point);
        this.goal.yaw -= twist;
        this.grabbed = point;
        if (this.through(middle).y < -0.05) this.pan(middle);
    }

    centre() {
        const hit = this.terrain.hit(this.goal.at, lookAlong(this.goal.yaw, this.goal.pitch));
        return hit && hit.distanceTo(this.goal.at) > 30 ? hit : null;
    }

    turn(yaw, pitch, pivot) {
        const { goal } = this;
        goal.yaw += yaw;
        if (!pivot) {
            goal.pitch = clamp(goal.pitch + pitch, -1.55, 1.4);
            return;
        }
        const away = pivot.distanceTo(goal.at);
        goal.pitch = clamp(goal.pitch + pitch, -1.55, Math.min(-0.12, Math.max(-0.12, goal.pitch)));
        goal.at.copy(pivot).addScaledVector(lookAlong(goal.yaw, goal.pitch), -away);
    }

    zoom(factor, spot, point = this.target(spot ?? new THREE.Vector2())) {
        const { at } = this.goal;
        const away = at.distanceTo(point);
        factor = clamp(factor, Math.min(1, 3 / away), Math.max(1, this.limit / away));
        at.sub(point).multiplyScalar(factor).add(point);
    }

    keyboard(dt) {
        const pressed = new Set(this.held);
        for (const action of this.keys.values()) pressed.add(action);
        if (!pressed.size) return;
        const { goal } = this, has = (k) => (pressed.has(k) ? 1 : 0);
        const speed = clamp(this.clearance() * 1.1, 10, 4000) * (this.fast ? 3 : 1) * dt;
        const ahead = (has("forward") - has("back")) * speed, right = (has("right") - has("left")) * speed;
        goal.at.x += Math.sin(goal.yaw) * ahead + Math.cos(goal.yaw) * right;
        goal.at.z += -Math.cos(goal.yaw) * ahead + Math.sin(goal.yaw) * right;
        const yaw = (has("turnRight") - has("turnLeft")) * 1.4 * dt, pitch = (has("tiltUp") - has("tiltDown")) * 1 * dt;
        if (yaw || pitch) this.turn(yaw, pitch, this.centre());
        const zoom = has("away") - has("closer");
        if (zoom) this.zoom(Math.exp(zoom * 1.6 * dt));
    }

    // The pose from which all of the given bounds fits on the screen
    overview(bounds, yaw = 0) {
        const pitch = this.camera.aspect < 0.8 ? -1.15 : -0.98;
        const corners = [];
        for (const x of [bounds.minX, bounds.maxX]) for (const y of [0, bounds.maxY]) for (const z of [bounds.minZ, bounds.maxZ]) corners.push(new THREE.Vector3(x, y, z));
        const direction = lookAlong(yaw, pitch), right = new THREE.Vector3(Math.cos(yaw), 0, Math.sin(yaw));
        const up = new THREE.Vector3().crossVectors(right, direction);
        const t = Math.tan((this.camera.fov * RAD) / 2);
        const focus = new THREE.Vector3((bounds.minX + bounds.maxX) / 2, 0, (bounds.minZ + bounds.maxZ) / 2);
        let away = 100;
        for (let round = 0; round < 30; round++) {
            const at = focus.clone().addScaledVector(direction, -away);
            let x0 = 9, x1 = -9, y0 = 9, y1 = -9;
            for (const corner of corners) {
                const v = corner.clone().sub(at), depth = Math.max(1, v.dot(direction));
                const x = v.dot(right) / (depth * t * this.camera.aspect), y = v.dot(up) / (depth * t);
                x0 = Math.min(x0, x); x1 = Math.max(x1, x); y0 = Math.min(y0, y); y1 = Math.max(y1, y);
            }
            focus.addScaledVector(right, ((x0 + x1) / 2) * away * t * this.camera.aspect).addScaledVector(up, ((y0 + y1) / 2) * away * t);
            away *= clamp(Math.max((x1 - x0) / 1.84, (y1 - y0) / 1.72), 0.25, 4);
        }
        this.limit = away * 1.3;
        return { at: focus.addScaledVector(direction, -away), yaw, pitch };
    }

    // How far a pose is from what it looks at
    depth(pose) {
        const hit = this.terrain.hit(pose.at, lookAlong(pose.yaw, pose.pitch), 20000);
        return hit ? hit.distanceTo(pose.at) : clamp(this.clearance(pose.at), 5, 5000);
    }

    set(pose) {
        for (const p of [this.pose, this.goal]) {
            p.at.copy(pose.at);
            p.yaw = pose.yaw;
            p.pitch = pose.pitch;
        }
        this.flight = this.follow = this.onarrive = null;
    }

    // Flies in a curve to a pose, or to what a function returns, which may move meanwhile
    fly(to, away) {
        const { pose } = this;
        const end = typeof to === "function" ? to : () => to;
        const from = { yaw: pose.yaw, pitch: pose.pitch, away: this.depth(pose) };
        from.focus = pose.at.clone().addScaledVector(lookAlong(pose.yaw, pose.pitch), from.away);
        const goal = end(), length = away ?? this.depth(goal);
        const distance = from.focus.distanceTo(goal.at.clone().addScaledVector(lookAlong(goal.yaw, goal.pitch), length));
        const high = Math.max(from.away, length);
        const rise = Math.log(Math.max(1, (distance * 0.7) / high));
        const steps = Math.abs(Math.log(from.away / length)) + 2 * rise + Math.min(2, distance / high);
        this.flight = { from, end, away: length, rise, t: 0, time: this.calm.matches ? 0.001 : clamp(0.8 + steps * 0.42, 0.8, 5) };
        this.goal.yaw = pose.yaw;
    }

    frame(dt) {
        const { pose, goal, flight } = this;
        if (flight) {
            flight.t = Math.min(1, flight.t + dt / flight.time);
            const s = flight.t * flight.t * (3 - 2 * flight.t), end = flight.end();
            const turn = end.yaw - flight.from.yaw;
            goal.yaw = flight.from.yaw + (turn - Math.round(turn / (2 * Math.PI)) * 2 * Math.PI) * s;
            goal.pitch = flight.from.pitch + (end.pitch - flight.from.pitch) * s;
            const away = Math.exp(Math.log(flight.from.away) * (1 - s) + Math.log(flight.away) * s + flight.rise * 4 * s * (1 - s));
            const focus = end.at.clone().addScaledVector(lookAlong(end.yaw, end.pitch), flight.away);
            // Close by, the way across the ground passes quickly; high up it does not
            const sideways = 1 - (1 - s) ** 1.6;
            focus.lerpVectors(flight.from.focus, focus, sideways);
            goal.at.copy(focus).addScaledVector(lookAlong(goal.yaw, goal.pitch), -away);
            if (flight.t === 1) {
                this.flight = null;
                const arrived = this.onarrive;
                this.onarrive = null;
                arrived?.();
            }
        } else {
            this.keyboard(dt);
            if (this.follow) {
                const now = this.follow.where();
                if (now) goal.at.add(now.clone().sub(this.follow.last));
                if (now) this.follow.last = now.clone();
            }
        }
        this.keepAbove(goal);
        const k = flight ? 1 : 1 - Math.exp(-dt * (this.calm.matches ? 60 : 16));
        pose.at.lerp(goal.at, k);
        pose.yaw += (goal.yaw - pose.yaw) * k;
        pose.pitch += (goal.pitch - pose.pitch) * k;
        const floor = this.floor(pose.at);
        if (pose.at.y < floor - 0.6) pose.at.y = floor - 0.6;

        const { camera } = this;
        camera.position.copy(pose.at);
        camera.rotation.set(pose.pitch, -pose.yaw, 0, "YXZ");
        const near = clamp(this.clearance(pose.at) * 0.15, 0.1, 600);
        if (Math.abs(near - camera.near) > camera.near * 0.02) {
            camera.near = near;
            camera.far = Math.max(40000, this.limit * 3); // a big world is seen from far away
            camera.updateProjectionMatrix();
        }
        camera.updateMatrixWorld();
    }

    floor(at) {
        let y = 0;
        for (const [x, z] of [[0, 0], [1, 0], [-1, 0], [0, 1], [0, -1]]) y = Math.max(y, this.terrain.height(at.x + x, at.z + z));
        return y + 1.7;
    }

    keepAbove(goal) {
        const { bounds } = this.terrain;
        if (bounds) {
            const room = this.limit;
            goal.at.x = clamp(goal.at.x, bounds.minX - room, bounds.maxX + room);
            goal.at.z = clamp(goal.at.z, bounds.minZ - room, bounds.maxZ + room);
        }
        goal.at.y = clamp(goal.at.y, this.floor(goal.at), this.limit * 1.1);
    }
}
