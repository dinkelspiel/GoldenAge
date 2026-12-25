// One still picture of a world, for the home page. Once it is taken, the graphics memory and the workers are given back.
import * as THREE from "three";
import { Sky } from "./sky.js";
import { Terrain } from "./terrain.js";
import { buildTextures } from "./textures.js";

const PATIENCE = 20000;
const RAD = Math.PI / 180;

// Draws what the address "world/x/y/z/yaw/pitch" shows on a 2D canvas, at the size the canvas has on the page. Fails if there is nothing to show.
export async function preview(canvas, address) {
    const [world, ...numbers] = address.split("/");
    const [x, y, z, yaw, pitch] = numbers.map(Number);
    const response = await fetch("/api/map");
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const { textures, worlds } = await response.json();
    if (worlds?.find((w) => w.id === world)?.state !== "ready") throw new Error("the world isn't ready");

    const { clientWidth: width, clientHeight: height } = canvas;
    const renderer = new THREE.WebGLRenderer({ antialias: true });
    let terrain;
    try {
        renderer.outputColorSpace = THREE.LinearSRGBColorSpace;
        renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
        renderer.setSize(width, height, false);
        const wide = width > height * 2;
        const camera = new THREE.PerspectiveCamera(wide ? 40 : 55, width / height, 1, 40000);
        camera.position.set(x, y, z);
        camera.rotation.set(pitch * RAD, -yaw * RAD, 0, "YXZ");
        camera.updateMatrixWorld();

        const scene = new THREE.Scene();
        const sky = new Sky(scene, textures);
        terrain = new Terrain(renderer, scene, await buildTextures(textures), { budget: 128e6 });
        await Promise.all([sky.ready, terrain.open(world)]);
        if (!terrain.bounds) throw new Error("the world is empty");
        sky.show(world, terrain);

        const start = performance.now();
        for (let now = start; !terrain.complete && now - start < PATIENCE; ) {
            now = await new Promise(requestAnimationFrame);
            terrain.frame(camera, height, wide ? 4 : 2, now); // coarser levels would lose walls one block thick
        }
        if (!terrain.drawn.length) throw new Error("no tile arrived in time");
        sky.frame(camera, terrain, 0);
        renderer.render(scene, camera);
        canvas.width = renderer.domElement.width;
        canvas.height = renderer.domElement.height;
        canvas.getContext("2d").drawImage(renderer.domElement, 0, 0);
        return { tiles: terrain.tiles.size, downloaded: terrain.downloaded, meshes: terrain.bytes, took: performance.now() - start };
    } finally {
        for (const worker of terrain?.workers ?? []) worker.terminate();
        renderer.dispose();
        renderer.forceContextLoss();
    }
}
