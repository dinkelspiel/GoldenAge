// What is around the world: beta's sky, square sun and flat clouds, or the dark red of the nether.
import * as THREE from "three";
import { picture } from "./textures.js";

const CLOUD_HEIGHT = 108.33, CLOUD_TILE = 2048;
const SUN = new THREE.Vector3(0.62, 0.72, -0.31).normalize();

export const AROUND = {
    overworld: { sky: 0x79a6ff, horizon: 0xc0d8ff, below: 0x5f86d4, fog: 0.00016 },
    nether: { sky: 0x330808, horizon: 0x330808, below: 0x260606, fog: 0.0009 },
};

const vertexShader = `
varying vec2 at;
varying vec3 world;
void main() {
    at = uv;
    world = (modelMatrix * vec4(position, 1.0)).xyz;
    gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
}`;

export class Sky {
    constructor(scene, textures) {
        this.group = new THREE.Group();
        scene.add(this.group);
        this.colours = { sky: { value: new THREE.Color() }, horizon: { value: new THREE.Color() }, below: { value: new THREE.Color() } };
        const shell = (vertex, fragment, uniforms, extra) =>
            new THREE.ShaderMaterial({ vertexShader: vertex, fragmentShader: fragment, uniforms, depthWrite: false, ...extra });

        this.dome = new THREE.Mesh(
            new THREE.SphereGeometry(1, 32, 24),
            shell(vertexShader, `
                varying vec3 world;
                uniform vec3 sky, horizon, below;
                void main() {
                    float up = normalize(world - cameraPosition).y;
                    vec3 c = up > 0.0 ? mix(horizon, sky, smoothstep(0.02, 0.42, up)) : mix(horizon, below, smoothstep(0.0, 0.5, -up));
                    gl_FragColor = vec4(c, 1.0);
                }`, this.colours, { side: THREE.BackSide, depthTest: false }),
        );
        this.dome.renderOrder = -3;

        this.sun = new THREE.Mesh(
            new THREE.PlaneGeometry(0.6, 0.6),
            shell(vertexShader, `
                varying vec2 at;
                uniform sampler2D map;
                void main() { gl_FragColor = texture2D(map, at); }`,
            { map: { value: null } }, { depthTest: false, blending: THREE.AdditiveBlending, side: THREE.DoubleSide }),
        );
        this.sun.position.copy(SUN);
        this.sun.lookAt(0, 0, 0);
        this.sun.renderOrder = -2; // not marked transparent, or three would draw it after the ground

        this.clouds = new THREE.Mesh(
            new THREE.PlaneGeometry(1, 1).rotateX(-Math.PI / 2),
            shell(vertexShader, `
                varying vec3 world;
                uniform sampler2D map;
                uniform float drift, strength;
                void main() {
                    float cover = texture2D(map, (world.xz + vec2(drift, 0.0)) / ${CLOUD_TILE}.0).a;
                    float away = length(world - cameraPosition);
                    float a = (cover > 0.5 ? 0.8 : 0.0) * strength * (1.0 - smoothstep(900.0, 2200.0, away));
                    if (a < 0.004) discard;
                    gl_FragColor = vec4(1.0, 1.0, 1.0, a);
                }`,
            { map: { value: null }, drift: { value: 0 }, strength: { value: 1 } }, { transparent: true, side: THREE.DoubleSide }),
        );
        this.clouds.scale.set(5000, 1, 5000);
        this.clouds.renderOrder = 3;
        for (const mesh of [this.dome, this.sun, this.clouds]) {
            mesh.frustumCulled = false;
            this.group.add(mesh);
        }

        this.ready = Promise.all([
            picture("sun", textures, 32, 32, (c) => {
                c.fillStyle = "#000";
                c.fillRect(0, 0, 32, 32);
                c.fillStyle = "#fffbe0";
                c.fillRect(12, 12, 8, 8);
            }),
            picture("clouds", textures, 256, 256, (c) => {
                c.fillStyle = "#fff";
                let s = 3;
                const next = (n) => (s = (Math.imul(s, 1103515245) + 12345) >>> 0) % 7919 % n;
                for (let i = 0; i < 260; i++) c.fillRect(next(240), next(250), 4 + next(14), 2 + next(6));
            }),
        ]).then(([sun, clouds]) => {
            this.sun.material.uniforms.map.value = sun;
            this.clouds.material.uniforms.map.value = clouds;
        });
    }

    show(world, terrain) {
        const around = AROUND[world] ?? AROUND.overworld;
        // Colours are written to the screen as they are, like the textures
        const set = (c, hex) => c.setRGB((hex >> 16) / 255, ((hex >> 8) & 255) / 255, (hex & 255) / 255, THREE.LinearSRGBColorSpace);
        for (const part of ["sky", "horizon", "below"]) set(this.colours[part].value, around[part]);
        set(terrain.uniforms.fogColour.value, around.horizon);
        this.fog = around.fog;
        this.sun.visible = world !== "nether";
        this.outside = world !== "nether";
    }

    frame(camera, terrain, seconds) {
        const away = camera.near * 20;
        this.dome.position.copy(camera.position);
        this.dome.scale.setScalar(away);
        this.sun.position.copy(SUN).multiplyScalar(away).add(camera.position);
        this.sun.scale.setScalar(away);
        // Clouds would lie between a high camera and the world
        const strength = 1 - THREE.MathUtils.smoothstep(camera.position.y, 115, 190);
        this.clouds.visible = this.outside && strength > 0;
        this.clouds.position.set(camera.position.x, CLOUD_HEIGHT, camera.position.z);
        this.clouds.material.uniforms.strength.value = strength;
        this.clouds.material.uniforms.drift.value = (seconds * 0.6) % CLOUD_TILE;
        terrain.uniforms.fogDensity.value = this.fog * (1 - THREE.MathUtils.smoothstep(camera.position.y, 150, 900));
    }
}
