import * as THREE from 'three';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';

// Every model in the registry currently ships POSITION + TEXCOORD_0 and no
// NORMAL attribute. three.js declares `attribute vec3 normal` whenever the
// material needs it, and an unbound attribute reads as (0, 0, 0), so
// MeshStandardMaterial's `normalize(vNormal)` divides zero by zero: lighting
// is undefined (black/garbage) on every surface. GLTFLoader does not fill the
// gap, so the runtime has to.
//
// Smooth (averaged) normals are the right default here: the wall/floor/avatar
// meshes are indexed and densely tessellated, so averaging reproduces the
// surface the geometry already describes. Returns how many meshes it fixed so
// callers (and tests) can see what it did.
export function ensureVertexNormals(model) {
  let computed = 0;
  model?.traverse?.((child) => {
    if (!child.isMesh || !child.geometry) return;
    const geometry = child.geometry;
    if (!geometry.getAttribute('position')) return;
    if (geometry.getAttribute('normal')) return; // authored normals win
    geometry.computeVertexNormals();
    computed++;
  });
  return computed;
}

export class AssetResolver {
  constructor(scene, endpoint = 'https://cloud.nitroxr.com') {
    this.scene = scene;
    this.endpoint = endpoint;
    this.loader = new GLTFLoader();
    this.cache = new Map(); // assetId -> { mesh, material }
    this.inflight = new Map(); // assetId -> shared promise (dedupes concurrent resolves)
    this.loadingQueue = [];
    this.isProcessing = false;
  }

  async resolve(assetId, priority = 4) {
    if (this.cache.has(assetId)) {
      return this.cache.get(assetId);
    }
    // Concurrent callers for the same id share one fetch + one GLB load
    // instead of each queueing their own (e.g. 100 maze walls, 1 fetch).
    if (!this.inflight.has(assetId)) {
      const pending = new Promise((resolve) => {
        this.loadingQueue.push({ assetId, priority, resolve });
        this.loadingQueue.sort((a, b) => a.priority - b.priority);
        this.processQueue();
      }).finally(() => {
        this.inflight.delete(assetId);
      });
      this.inflight.set(assetId, pending);
    }
    return this.inflight.get(assetId);
  }

  async processQueue() {
    if (this.isProcessing || this.loadingQueue.length === 0) return;
    this.isProcessing = true;

    const { assetId, resolve } = this.loadingQueue.shift();

    try {
      // 1. Query the Cloud Body for metadata
      const base = (typeof globalThis !== 'undefined' && globalThis.NitroXR && globalThis.NitroXR.Cloud && globalThis.NitroXR.Cloud.endpoint) || this.endpoint;
      const response = await fetch(`${base}/assets/${assetId}`);
      if (!response.ok) throw new Error(`Asset ${assetId} not found`);
      
      const metadata = await response.json();
      const { glb_url, audio_url, properties = {}, type = 'model' } = metadata;

      // Audio assets carry no GLB, so skip the model load and hand back the
      // URL. Only treat as audio when there is no model to load — an entry
      // with both glb_url and audio_url is a model that also has a sound, and
      // must still resolve its mesh.
      const isAudio = type === 'audio' || (!!audio_url && !glb_url);
      if (isAudio) {
        const asset = { kind: 'audio', metadata: { ...metadata, audio_url: audio_url || glb_url } };
        this.cache.set(assetId, asset);
        resolve(asset);
        return;
      }

      // Registry entry without a binary yet (e.g. seed templates before R2
      // upload): use the fallback primitive instead of erroring the loop.
      if (!glb_url) {
        const asset = { model: this.createFallbackModel(), metadata };
        this.cache.set(assetId, asset);
        resolve(asset);
        return;
      }

      // 2. Stream the GLB from R2/CDN
      const gltf = await this.loader.loadAsync(glb_url);
      const model = gltf.scene;

      // 2b. Fill missing normals before any material touches the geometry.
      // See ensureVertexNormals(): the shipped GLBs have none, and without
      // them every MeshStandardMaterial surface shades with a zero normal.
      ensureVertexNormals(model);

      // 3. Apply PBR Properties from metadata
      model.traverse((child) => {
        if (child.isMesh) {
          child.material.metalness = properties.metallic ?? 0.5;
          child.material.roughness = properties.roughness ?? 0.5;
        }
      });

      // 4. Apply registry scale (number = uniform, array = xyz). Calibrates
      // AI-generated models to world units without touching game code.
      const s = properties.scale;
      if (s !== undefined) {
        const [sx, sy, sz] = Array.isArray(s) ? s : [s, s, s];
        model.scale.set(sx ?? 1, sy ?? 1, sz ?? 1);
      }

      const asset = { model, metadata };
      this.cache.set(assetId, asset);
      resolve(asset);
    } catch (e) {
      console.error(`NitroXR: Failed to resolve asset ${assetId}:`, e);
      resolve({ model: this.createFallbackModel(), metadata: { error: true } });
    } finally {
      this.isProcessing = false;
      this.processQueue();
    }
  }

  createFallbackModel() {
    const geo = new THREE.BoxGeometry(1, 1, 1);
    const mat = new THREE.MeshStandardMaterial({ color: 0xff00ff }); // Magenta error color
    return new THREE.Mesh(geo, mat);
  }
}
