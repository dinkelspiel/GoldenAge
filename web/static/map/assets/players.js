// Players as beta's walking figure, moving smoothly between the messages of the server.
import * as THREE from "three";
import { picture } from "./textures.js";

const PX = 1.8 / 32; // a figure is 32 pixels high

// One box of the figure with its six pieces of the 64x32 skin, hanging from its joint
function limb(w, h, d, u, v, top, mirror = false) {
    const geometry = new THREE.BoxGeometry(w * PX, h * PX, d * PX);
    geometry.translate(0, (top - h / 2) * PX, 0);
    const uv = geometry.attributes.uv, shade = new Float32Array(24);
    // three's order: +x -x +y -y +z -z; the face of the figure looks towards +z
    const parts = [[u + d + w, v + d, d, h], [u, v + d, d, h], [u + d, v, w, d], [u + d + w, v, w, d], [u + d, v + d, w, h], [u + 2 * d + w, v + d, w, h]];
    parts.forEach(([x, y, a, b], i) => {
        for (let k = 0; k < 4; k++) {
            const left = (k & 1) === (mirror ? 1 : 0);
            uv.setXY(i * 4 + k, (left ? x : x + a) / 64, (k < 2 ? y : y + b) / 32);
            shade[i * 4 + k] = [0.6, 0.6, 1, 0.5, 0.8, 0.8][i];
        }
    });
    geometry.setAttribute("shade", new THREE.BufferAttribute(shade, 1));
    return geometry;
}

const turnTo = (from, to) => from + (((((to - from) % 360) + 540) % 360) - 180);

export class Players {
    constructor(scene, textures) {
        this.group = new THREE.Group();
        scene.add(this.group);
        this.list = new Map();
        this.material = new THREE.ShaderMaterial({
            vertexShader: `
                attribute float shade;
                varying vec2 at;
                varying float light;
                void main() {
                    at = uv;
                    light = shade;
                    gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
                }`,
            fragmentShader: `
                uniform sampler2D skin;
                varying vec2 at;
                varying float light;
                void main() {
                    vec4 c = texture2D(skin, at);
                    if (c.a < 0.5) discard;
                    gl_FragColor = vec4(c.rgb * light, 1.0);
                }`,
            uniforms: { skin: { value: null } },
        });
        this.shapes = {
            head: limb(8, 8, 8, 0, 0, 8), body: limb(8, 12, 4, 16, 16, 0), armR: limb(4, 12, 4, 40, 16, 2),
            armL: limb(4, 12, 4, 40, 16, 2, true), legR: limb(4, 12, 4, 0, 16, 0), legL: limb(4, 12, 4, 0, 16, 0, true),
        };
        this.ready = picture("char", textures, 64, 32, (c) => {
            const fill = (colour, ...r) => ((c.fillStyle = colour), c.fillRect(...r));
            fill("#b58a6c", 0, 0, 32, 16);
            fill("#3a2a1c", 8, 0, 8, 8);
            fill("#3a2a1c", 0, 8, 32, 2);
            fill("#3a2a1c", 24, 8, 8, 8);
            fill("#ffffff", 9, 12, 2, 1);
            fill("#ffffff", 13, 12, 2, 1);
            fill("#3b3b8f", 10, 12, 1, 1);
            fill("#3b3b8f", 13, 12, 1, 1);
            fill("#3a3f8a", 0, 16, 16, 16);
            fill("#1f9a9a", 16, 16, 24, 16);
            fill("#b58a6c", 40, 16, 16, 16);
            fill("#1f9a9a", 40, 16, 16, 8);
        }).then((skin) => (this.material.uniforms.skin.value = skin));
    }

    figure() {
        const figure = new THREE.Group(), part = (name, x, y) => {
            const mesh = new THREE.Mesh(this.shapes[name], this.material);
            mesh.position.set(x * PX, y * PX, 0);
            figure.add(mesh);
            return mesh;
        };
        // Seen from the front the right arm is on the left
        const parts = { body: part("body", 0, 24), armR: part("armR", -6, 22), armL: part("armL", 6, 22), legR: part("legR", -2, 12), legL: part("legL", 2, 12), head: part("head", 0, 24) };
        this.group.add(figure);
        return { figure, parts };
    }

    // Players in the world on the screen, as sent by the server
    update(players, now) {
        const here = new Set();
        for (const p of players) {
            here.add(p.name);
            let one = this.list.get(p.name);
            const to = { x: p.x, y: p.y, z: p.z, yaw: p.yaw, pitch: p.pitch };
            if (!one) {
                one = { ...this.figure(), at: { ...to }, from: { ...to }, to, body: p.yaw, stride: 0, speed: 0, since: now, took: 1 };
                this.list.set(p.name, one);
                continue;
            }
            const jump = Math.hypot(to.x - one.at.x, to.y - one.at.y, to.z - one.at.z);
            one.from = jump > 32 ? { ...to } : { ...one.at };
            one.to = to;
            one.took = Math.min(400, Math.max(120, (now - one.since) * 1.15));
            one.since = now;
        }
        for (const [name, one] of this.list) {
            if (here.has(name)) continue;
            this.group.remove(one.figure);
            this.list.delete(name);
        }
    }

    position(name) {
        const at = this.list.get(name)?.at;
        return at ? new THREE.Vector3(at.x, at.y, at.z) : null;
    }

    frame(now, dt) {
        for (const one of this.list.values()) {
            const { from, to, at, parts } = one, t = Math.min(1, (now - one.since) / one.took);
            const x = at.x, z = at.z;
            for (const k of ["x", "y", "z", "pitch"]) at[k] = from[k] + (to[k] - from[k]) * t;
            at.yaw = turnTo(from.yaw, to.yaw) * t + from.yaw * (1 - t);
            const moved = Math.hypot(at.x - x, at.z - z);
            one.speed += (Math.min(1, moved / Math.max(dt, 0.001) / 4.3) - one.speed) * Math.min(1, dt * 10);
            one.stride += moved * 2.4;
            // The body follows where one walks and at most 50 degrees behind the head
            if (moved > 0.002) one.body += (turnTo(one.body, (Math.atan2(-(at.x - x), at.z - z) * 180) / Math.PI) - one.body) * Math.min(1, dt * 8);
            const off = turnTo(at.yaw, one.body) - at.yaw;
            one.body = at.yaw + Math.max(-50, Math.min(50, off));
            one.figure.position.set(at.x, at.y, at.z);
            // Bukkit: yaw 0 looks to +z and 90 to -x
            one.figure.rotation.y = (-one.body * Math.PI) / 180;
            parts.head.rotation.set((at.pitch * Math.PI) / 180, ((one.body - at.yaw) * Math.PI) / 180, 0, "YXZ");
            const swing = Math.cos(one.stride) * one.speed, idle = Math.sin(now / 900) * 0.04;
            parts.legR.rotation.x = swing * 1.1;
            parts.legL.rotation.x = -swing * 1.1;
            parts.armR.rotation.set(-swing * 0.9, 0, -0.05 - idle);
            parts.armL.rotation.set(swing * 0.9, 0, 0.05 + idle);
        }
    }
}
