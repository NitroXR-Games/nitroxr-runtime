# NitroXR Runtime SDK Documentation

Welcome to the NitroXR Runtime. This engine separates the **Brain** (Client Logic) from the **Body** (Cloud Assets).

## 1. Quick Start

### Installation
```bash
npm install @nitroxr/runtime
```

### Basic Setup
```javascript
import { NitroXR } from '@nitroxr/runtime';

const scene = new NitroXR.Scene();
const player = await scene.createEntity('player', {
  position: [0, 1.6, 0],
  model: 'nitro_player_avatar' // Asset ID from Cloud
});

NitroXR.onUpdate((input) => {
  // Handle movement based on input
  if (input.forward) {
    player.setPosition([...player.position]); // Update position
  }
  scene.update(); // Step physics and render
});
```

## 2. Core API Reference

### `NitroXR.Scene`
The orchestrator of the 3D world.
- `createEntity(id, props)`: Creates a visual and physical entity.
  - `props.model`: Either a primitive (`'cube'`, `'sphere'`) or a Cloud Asset ID.
  - `props.position`: `[x, y, z]` coordinates.
  - `props.physics`: `{ isStatic: boolean, velocity: [x,y,z] }`.
- `update(deltaTime)`: Processes the physics step and renders the frame.
- `clear()`: Wipes the scene.

### `NitroXR.Cloud`
The interface to the Cloud Body.
- `submit(data)`: Sends scores or state to the Cloudflare Worker.
- `getGhost(userId)`: Retrieves recorded path data for an async racer.

### `NitroXR.onUpdate(callback)`
The deterministic heartbeat. Runs at the display's refresh rate.
For XR headsets, prefer `scene.startLoop(callback)` which uses
`renderer.setAnimationLoop` so frames stay synced in immersive mode.

## 2b. Input Bridge (Lap 4)

`scene.getInput()` (or the `input` argument in loop callbacks) merges
desktop and XR input into one object:

- `forward/backward/left/right`: booleans (WASD/arrows or thumbstick)
- `moveX/moveZ`: analog axes in -1..1
- `interact/shoot/reload/changeAvatar`: action buttons
  (keyboard: E/Space/Enter = interact; XR: trigger = shoot,
  grip = reload, stick-click = interact)
- `toggleEditor`: debug key T
- `xrActive`: true while an immersive session is presenting
- `deltaTime/timestamp`: frame timing

Locomotion moves `scene.rig`, never the camera directly — the headset
owns the camera pose. Example:

```javascript
scene.startLoop((input) => {
  const speed = 2 * input.deltaTime;
  if (input.forward) scene.moveRig(0, -speed);
  if (input.backward) scene.moveRig(0, speed);
  if (input.left) scene.moveRig(-speed, 0);
  if (input.right) scene.moveRig(speed, 0);
  scene.update(input.deltaTime);
});

// Enter immersive VR (must be called from a user gesture):
// await scene.inputBridge.enterXR();
// Or add the default button: await scene.enableVRButton();
```

## 3. Asset Pipeline

NitroXR uses **Asset IDs** instead of file paths.

1. **Upload**: Upload your `.glb` model to Cloudflare R2 under your namespace:
   `{org}/{game}/models/...` (e.g. `nitroxr-games/maze/models/wall_plain.glb`).
2. **Register**: Add the ID $\to$ URL mapping in the Cloud Registry (KV/D1),
   including `org` + `game` (default: `nitroxr-games`/`maze`).
3. **Reference**: Use the ID in your code: `model: 'my_custom_model'`.

Multi-tenant key layout: `games-assets.nitroxr.com/{org}/{game}/{kind}/{file}`.
Two orgs/games can never collide because the namespace is part of the URL.

The `AssetResolver` handles the streaming, caching, and PBR material application automatically.

## 3b. Cloud API (Lap 5)

The Worker (`worker/index.js`) exposes the Body over HTTP with CORS enabled:

- `GET /health` — liveness probe
- `GET /assets` — list registry (KV overrides + seeds)
- `GET /assets/:id` — resolve one asset to `{ glb_url, texture_url, properties }`
- `POST /assets` — register/update an entry (AI pipeline writes here)
- `POST /submit` — `{ userId, value, gameId }` score submit
- `GET /leaderboard/:gameId?limit=` — top scores, sorted desc
- `POST /ghost/:userId?gameId=` — `{ path }` ghost upload
- `GET /ghost/:userId?gameId=` — ghost download (404 when absent)

The SDK mirrors these in `NitroXR.Cloud`: `setEndpoint`,
`resolveAsset`, `listAssets`, `registerAsset`, `submitScore`,
`getLeaderboard`, `submitGhost`, `getGhost`. Point the client at
your deployment before booting:

```javascript
NitroXR.Cloud.setEndpoint('https://cloud.nitroxr.com');
```

### Liveness probe

`NitroXR.Cloud.checkHealth()` probes `GET /health` and resolves to a result
object - it never rejects, so a caller can render a status indicator without a
`try/catch`:

```javascript
const { ok, status, service } = await NitroXR.Cloud.checkHealth();
// ok     - true only on 2xx AND a body of { ok: true }
// status - the HTTP status, or 0 when the Worker was never reached
// service - the Worker's self-reported service name, e.g. 'nitroxr-runtime-worker'
```

A bare 2xx is not enough: an HTML error page from a CDN or a captive portal
answers 200 and would otherwise read as "healthy". The request is aborted
after 5s by default (`checkHealth(timeoutMs)`), so a hung Worker cannot leave
a caller spinning.

### Deploy checklist (Cloudflare free tier)

1. `wrangler kv:namespace create NITRO_KV` → put the id in `worker/wrangler.toml`
2. `wrangler r2 bucket create nitroxr-games-assets` → upload `.glb`/textures
   under `{org}/{game}/...`
3. Set `ASSET_BASE_URL` in `worker/wrangler.toml` to the public R2 base
4. `wrangler deploy` from `worker/` (or merge to `main` — CI deploys)
5. Optional: seed/override entries via `POST /assets`

## 3c. Ghost Replay (Lap 6)

Async racing without realtime networking. Record the local run, upload the
compressed payload, race a rival's ghost later:

```javascript
import { NitroXR, GhostRecorder, GhostPlayer } from '@nitroxr/runtime';

// Record at 10Hz during play
const recorder = new GhostRecorder({ hz: 10 });
scene.startLoop((input) => {
  // ... movement ...
  recorder.sample(player.position);
  scene.update(input.deltaTime);
});

// Finish: upload (~19% of raw JSON via mm-quantized deltas, format v1)
await NitroXR.Cloud.submitGhost('me', recorder.toPayload(), 'maze');

// Race: fetch + play back on a translucent entity
const ghost = await scene.createEntity('ghost-rival', { model: 'maze_ghost' });
const player2 = new GhostPlayer(ghost, { loop: true });
player2.load(await NitroXR.Cloud.getGhost('pro_player_1', 'maze'));
player2.play();
scene.startLoop((input) => {
  player2.update(); // O(1) amortized, interpolated between samples
  scene.update(input.deltaTime);
});
```

Raw point arrays also load (back-compat); unknown format versions throw.

## 4. Performance Guardrails

To prevent motion sickness in XR, the engine enforces:
- **16.6ms Frame Budget**: All logic must complete within one frame.
- **Async Assets**: Loading assets never blocks the render loop.
- **Deterministic Physics**: Movement is calculated using `deltaTime` to ensure consistency across different headset refresh rates.
