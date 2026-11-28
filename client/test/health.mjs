// Liveness probe. The contract is deliberately narrow: `ok` must be true ONLY
// when the Worker answered 2xx AND said `{ ok: true }`. Everything else -
// a 500, a DNS failure, an HTML error page from a CDN, a 200 with a body that
// is not JSON - must read as unhealthy, because the whole point of this method
// is to stop a status indicator from lying.
// Run: node test/health.mjs
import { Cloud } from '../src/index.js';

let pass = 0, fail = 0;
async function check(name, fn) {
  try { await fn(); pass++; console.log(`ok: ${name}`); }
  catch (e) { fail++; console.error(`FAIL: ${name}: ${e.message}`); }
}
function assert(cond, msg) { if (!cond) throw new Error(msg); }

const realFetch = globalThis.fetch;
const realEndpoint = Cloud.endpoint;

function mockFetch(handler) {
  const calls = [];
  globalThis.fetch = async (url, opts = {}) => {
    calls.push({ url, opts });
    return handler(url, opts);
  };
  return calls;
}
function teardown() { globalThis.fetch = realFetch; Cloud.endpoint = realEndpoint; }

await check('a healthy Worker reports ok', async () => {
  mockFetch(async () => new Response(JSON.stringify({ ok: true, service: 'nitroxr-runtime-worker' }), {
    status: 200, headers: { 'Content-Type': 'application/json' }
  }));
  try {
    const r = await Cloud.checkHealth();
    assert(r.ok === true, `expected ok=true, got ${JSON.stringify(r)}`);
    assert(r.status === 200, `expected status 200, got ${r.status}`);
    assert(r.service === 'nitroxr-runtime-worker', `service was ${r.service}`);
  } finally { teardown(); }
});

await check('it probes /health on the configured endpoint', async () => {
  const calls = mockFetch(async () => new Response(JSON.stringify({ ok: true }), { status: 200 }));
  Cloud.setEndpoint('https://example.test');
  try {
    await Cloud.checkHealth();
    assert(calls.length === 1, `expected 1 request, got ${calls.length}`);
    assert(calls[0].url === 'https://example.test/health', `hit ${calls[0].url}`);
  } finally { teardown(); }
});

await check('a 500 is not healthy', async () => {
  mockFetch(async () => new Response('boom', { status: 500 }));
  try {
    const r = await Cloud.checkHealth();
    assert(r.ok === false, 'a 500 must not read as healthy');
    assert(r.status === 500, `status was ${r.status}`);
  } finally { teardown(); }
});

await check('a network failure is not healthy and is distinguishable', async () => {
  mockFetch(async () => { throw new TypeError('Failed to fetch'); });
  try {
    const r = await Cloud.checkHealth();
    assert(r.ok === false, 'a network failure must not read as healthy');
    // status 0 = never reached the Worker, which is a different failure
    // from "reached it and it said no".
    assert(r.status === 0, `status was ${r.status}, expected 0`);
    assert(typeof r.error === 'string' && r.error.length > 0, 'no error message recorded');
  } finally { teardown(); }
});

await check('a 200 that is not JSON is not healthy', async () => {
  // A CDN error page or captive portal answers 200 with HTML.
  mockFetch(async () => new Response('<html>captive portal</html>', { status: 200 }));
  try {
    const r = await Cloud.checkHealth();
    assert(r.ok === false, 'an HTML body must not read as healthy');
    assert(r.status === 200, `status was ${r.status}`);
  } finally { teardown(); }
});

await check('a 200 without an ok field is not healthy', async () => {
  mockFetch(async () => new Response(JSON.stringify({ service: 'x' }), { status: 200 }));
  try {
    const r = await Cloud.checkHealth();
    assert(r.ok === false, 'a missing `ok` field must not read as healthy');
  } finally { teardown(); }
});

await check('it never rejects, so a caller can render without try/catch', async () => {
  const cases = [
    async () => new Response('x', { status: 503 }),
    async () => { throw new Error('boom'); },
    async () => new Response('not json', { status: 200 })
  ];
  for (const handler of cases) {
    mockFetch(handler);
    try {
      const r = await Cloud.checkHealth();
      assert(r && typeof r.ok === 'boolean', `bad result ${JSON.stringify(r)}`);
    } catch (e) {
      throw new Error(`checkHealth threw: ${e.message}`);
    } finally { teardown(); }
  }
});

await check('a hung request is aborted instead of hanging forever', async () => {
  // The Worker that never answers must not leave a status pill spinning.
  mockFetch((_url, opts = {}) => new Promise((_resolve, reject) => {
    const signal = opts.signal;
    if (!signal) return; // no signal: hang forever, like a real dead socket
    if (signal.aborted) return reject(new Error('aborted'));
    signal.addEventListener('abort', () => reject(new Error('aborted')));
  }));
  try {
    const r = await Cloud.checkHealth(25);
    assert(r.ok === false, 'a hung request must not read as healthy');
    assert(r.status === 0, `status was ${r.status}, expected 0`);
  } finally { teardown(); }
});

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
