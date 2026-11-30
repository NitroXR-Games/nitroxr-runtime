// AssetResolver tests with a stubbed fetch. Verifies the audio/model split,
// the cache, and the missing-normal repair. Run: node client/test/assets.mjs
// (wired into CI).
import * as THREE from 'three';
import { AssetResolver, ensureVertexNormals } from '../src/AssetResolver.js';

let pass = 0, fail = 0;
async function check(name, fn) {
  try { await fn(); pass++; console.log(`ok: ${name}`); }
  catch (e) { fail++; console.error(`FAIL: ${name}: ${e.message}`); }
}
function assert(c, m) { if (!c) throw new Error(m); }

function stubFetch(body, ok = true) {
  globalThis.fetch = async () => ({ ok, status: ok ? 200 : 404, json: async () => body });
}

await check('audio asset resolves without a model and is tagged', async () => {
  stubFetch({ id: 'a', type: 'audio', audio_url: 'https://cdn/a.ogg' });
  const r = new AssetResolver(null, 'http://x');
  const a = await r.resolve('a');
  assert(a.kind === 'audio', 'should be tagged as audio');
  assert(!('model' in a), 'must not carry a model');
  assert(a.metadata.audio_url === 'https://cdn/a.ogg', 'audio_url must survive');
});

await check('an asset with both glb_url and audio_url still loads its model', async () => {
  stubFetch({ id: 'm', type: 'model', glb_url: 'https://cdn/m.glb', audio_url: 'https://cdn/m.ogg' });
  const r = new AssetResolver(null, 'http://x');
  r.loader = { loadAsync: async () => ({ scene: { traverse() {}, scale: { set() {} } } }) };
  const a = await r.resolve('m');
  assert(a.kind !== 'audio', 'a model with an audio_url must not be treated as audio');
  assert(a.model, 'model should be present');
});

await check('missing glb_url falls back to a placeholder, not a throw', async () => {
  stubFetch({ id: 't', type: 'material' });
  const r = new AssetResolver(null, 'http://x');
  const a = await r.resolve('t');
  assert(a && a.model, 'expected the fallback model');
});

await check('a 404 resolves to the error fallback rather than rejecting', async () => {
  stubFetch({}, false);
  const r = new AssetResolver(null, 'http://x');
  const a = await r.resolve('missing');
  assert(a && a.model, 'expected fallback model on failure');
  assert(a.metadata && a.metadata.error === true, 'error should be flagged');
});

await check('resolved assets are cached (second resolve does not refetch)', async () => {
  let calls = 0;
  globalThis.fetch = async () => { calls++; return { ok: true, json: async () => ({ id: 'a', type: 'audio', audio_url: 'https://cdn/a.ogg' }) }; };
  const r = new AssetResolver(null, 'http://x');
  await r.resolve('a');
  await r.resolve('a');
  assert(calls === 1, `expected 1 fetch, got ${calls}`);
});

// --- missing normals -------------------------------------------------------
// The shipped GLBs carry POSITION + TEXCOORD_0 only. An unbound `normal`
// attribute is (0,0,0), and MeshStandardMaterial normalizes it -> NaN. These
// tests pin the repair and the "don't touch authored normals" rule.

function bareMesh() {
  const geometry = new THREE.BoxGeometry(1, 1, 1);
  geometry.deleteAttribute('normal');
  return new THREE.Mesh(geometry, new THREE.MeshStandardMaterial());
}

await check('a model with no NORMAL gets one normal per position, unit length', async () => {
  const mesh = bareMesh();
  const fixed = ensureVertexNormals(mesh);
  assert(fixed === 1, `expected 1 mesh fixed, got ${fixed}`);
  const position = mesh.geometry.getAttribute('position');
  const normal = mesh.geometry.getAttribute('normal');
  assert(!!normal, 'normal attribute is still missing');
  assert(normal.count === position.count, `normal.count ${normal.count} != position.count ${position.count}`);
  for (let i = 0; i < normal.count; i++) {
    const len = Math.hypot(normal.getX(i), normal.getY(i), normal.getZ(i));
    assert(Math.abs(len - 1) < 1e-5, `normal ${i} is not unit length (${len})`);
  }
});

await check('authored normals are left alone', async () => {
  const geometry = new THREE.BoxGeometry(1, 1, 1);
  const normal = geometry.getAttribute('normal');
  normal.setXYZ(0, 0, 1, 0); // sentinel that computeVertexNormals would not produce
  const before = Array.from(normal.array);
  const mesh = new THREE.Mesh(geometry, new THREE.MeshStandardMaterial());
  const fixed = ensureVertexNormals(mesh);
  assert(fixed === 0, `expected 0 meshes fixed, got ${fixed}`);
  assert(JSON.stringify(Array.from(geometry.getAttribute('normal').array)) === JSON.stringify(before),
    'authored normals were overwritten');
});

await check('resolve() repairs normals on the loaded GLB scene', async () => {
  stubFetch({ id: 'm', type: 'model', glb_url: 'https://cdn/m.glb' });
  const group = new THREE.Group();
  group.add(bareMesh());
  const r = new AssetResolver(null, 'http://x');
  r.loader = { loadAsync: async () => ({ scene: group }) };
  const asset = await r.resolve('m');
  let checked = 0;
  asset.model.traverse((child) => {
    if (!child.isMesh) return;
    checked++;
    assert(!!child.geometry.getAttribute('normal'), 'loaded mesh still has no normals');
  });
  assert(checked === 1, `expected 1 mesh, saw ${checked}`);
});

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
