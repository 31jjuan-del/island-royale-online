# Island Royale Online — World Sync Update 0.3.0

Servidor Express/Socket.IO y cliente Three.js integrado de Island Royale
Online. El cliente original, `Island_Royale_Animaciones_Pro.html`, se sirve junto
a `three.min.js` y mantiene mapa, bots, loot, tormenta, avión, paracaídas,
animaciones y controles táctiles. Los jugadores humanos se sincronizan con
autoridad del servidor. Las salas asignan semilla y ruta del avión desde el
servidor; el mapa se regenera con esa semilla antes de construir la escena.

## Requirements and local setup

- Node.js 20 or newer
- npm

```sh
npm install
cp .env.example .env
npm run build
npm test
npm start
```

The server listens on `PORT` (3000 by default). `GET /api/health` is the health
check and `GET /api/openapi.json` returns the API and Socket.IO event reference.

## REST API

| Method | Path | Purpose |
| --- | --- | --- |
| `GET` | `/api/health` | Service status and room count |
| `GET` | `/api/rooms` | Find joinable public lobbies (`?limit=1..100`) |
| `POST` | `/api/rooms` | Create an empty public/private lobby and return its invite code |
| `GET` | `/api/rooms/:roomId` | Read a public lobby |
| `POST` | `/api/rooms/:roomId/join` | Check that a public lobby can be joined; actual player admission uses Socket.IO |
| `GET` | `/api/openapi.json` | OpenAPI 3.1 document |

Example:

```sh
curl -X POST http://localhost:3000/api/rooms \
  -H 'content-type: application/json' \
  -d '{"name":"Friends","isPrivate":true}'
```

REST-created lobbies start empty. A Socket.IO client joins with `room:join`;
private lobbies require the returned `inviteCode`. `room:create` creates and
joins a lobby in one operation.

## Socket.IO protocol

Requests accept an acknowledgement callback returning `{ ok: true, ... }` or
`{ ok: false, error: { code, message } }`. Failed requests also emit
`server:error`.

| Client event | Payload summary |
| --- | --- |
| `room:create` | `{ name?, isPrivate?, maxPlayers?, playerName }` |
| `room:find` | `{}`; returns a non-finished public room or `null` |
| `room:join` | `{ roomId?, inviteCode?, playerName, reconnectToken? }`; can join in-progress rooms |
| `room:start` / `room:finish` | Host-only lifecycle actions; start requires two connected players |
| `player:spawn` | Server registers the aircraft corridor spawn before movement |
| `player:move` | `{ position, rotation, movement?, sequence }` after server spawn |
| `player:air-state` | `{ airState: "dive" \| "chute" \| "landed" }`; validates flight phases and landing height |
| `player:action` | `{ actionId, action, payload? }` (allowlisted action names) |
| `combat:fire` | `{ actionId, weaponId, targetPlayerId, origin, direction }` |

Movement and actions broadcast as `player:updated` and `player:action`.
Lifecycle and combat events include `room:state`, `game:starting`,
`game:started`, `game:start_cancelled`, `game:finished`, `player:spawned`,
`player:air-state`, `storm:state`, `player:health`, `combat:hit`, and
`player:eliminated`. Room snapshots include `worldSeed`, `aircraftRoute`,
`startedAt`, and the current storm state. Repeated action IDs are not applied
twice. Socket.IO player IDs and reconnect tokens are server-issued; the token
is a bearer secret and must not be shared.

## Browser multiplayer integration

The main HTML loads `three.min.js` and `/socket.io/socket.io.js` from this
server. JUGAR joins or creates a room; the host explicitly starts it after at
least two players join. The server announces `waiting`, `starting`,
`in_progress`, and `finished` states. The page reloads once with the room's
seed so the original map generator creates matching terrain, buildings, trees,
rocks, and initial bot/loot placements. Aircraft route and start timestamp are
shared; jump, parachute, and landing phases are validated and broadcast.
Storm timing, radius, and damage are server-owned. Players register their
flight spawn with `player:spawn`, then send movement at 20 Hz. Reconnect
credentials are held in `sessionStorage` for the lifetime of the browser tab
and the main client reclaims its existing player record instead of creating a
duplicate. JUGAR SOLO retains the original local bot match.

`client/islandRoyaleMultiplayer.js` remains available as a standalone adapter:

```js
import { IslandRoyaleMultiplayer } from "./islandRoyaleMultiplayer.js";

const multiplayer = new IslandRoyaleMultiplayer({
  serverUrl: "https://your-service.onrender.com",
  playerName: "Player",
  onEvent(event, payload) {
    // Apply remote player transforms to your existing Three.js entities.
    // Keep local bot simulation and existing game systems unchanged.
  }
});

const { room } = await multiplayer.findRoom();
if (room) await multiplayer.joinRoom({ roomId: room.id });
else await multiplayer.createRoom({ name: "Island Royale" });
await multiplayer.startGame(); // Host only
```

Call `syncLocalPlayer({ position, rotation, movement })` from the existing
game's update loop at an appropriate network tick rate. Remote-player snapshots
arrive via `onEvent`. Feed original-game weapon and target identifiers to
`fire()`; do not send client-authoritative damage. Keep the existing bot logic
local or bridge it separately; server-owned room capacity counts connected
human players.

## Gameplay rules and authority

`PLAYER_START_HEALTH` / `PLAYER_START_SHIELD` and `WEAPON_RULES_JSON` configure
the server-side combat profile. Example only (not Island Royale's original
weapon data):

```dotenv
PLAYER_START_HEALTH=100
PLAYER_START_SHIELD=0
WEAPON_RULES_JSON={"example-weapon":{"damage":25,"range":500,"cooldownMs":250}}
```

Weapon rules use the original client IDs (`RIFLE`, `PISTOLA`) as defaults and
can be overridden. The server applies damage, shield absorption, elimination,
and last-player-standing termination. It checks shooter/target status,
cooldown, range, an aim cone, and that the supplied shot origin is close to the
last server-known player position. It cannot authoritatively verify line of
sight, projectile travel, hitboxes, or collision with the generated world.

Movement validates finite bounded coordinates, monotonic sequences, and a
configurable generic speed bound. Tune `maxMovementSpeed` in the server
integration to the actual game's movement rules. Defaults are safe protocol
scaffolding, not claims about the original game.

## Configuration and deployment

See [.env.example](./.env.example). `CLIENT_ORIGIN` should be set to the
deployed game's exact origin; `*` is only a development default. Rooms and
player state are currently in-memory and are lost on restart. The included
Render service is configured as a single web instance; do not scale it to
multiple instances until a shared Socket.IO adapter and authoritative room
store are configured. Redis was evaluated but is not wired in: no Redis
endpoint/credentials are configured, and adding a client package alone would
not make the current in-memory room map shared. The included
[render.yaml](./render.yaml) builds with
`npm ci && npm run build`, starts
with `npm start`, and uses `/api/health` for health checks.

## Current limits

- Room state is in-memory and is lost on server restart; cross-instance
  matchmaking requires a shared store before horizontal scaling.
- Bot AI, bot health/eliminations, loot/chests, and inventory remain local
  simulations; the seed synchronizes their initial generated placements only.
  Their subsequent state is not shared or server-authoritative.
- The server owns storm radius/timing and storm damage, and owns the aircraft
  route/timeline and player air-phase transitions. Player flight physics still
  runs on the client and is bounded by the existing movement validator.
- The server does not yet have the exact generated obstacle geometry. It cannot
  authoritatively validate line of sight or collisions with buildings, rocks,
  or trees; local scenery raycasts remain non-authoritative.
- Session storage is tab-scoped and JavaScript-readable, not an HttpOnly secret
  store. Reconnection is supported within the grace window; long-term account
  authentication is not implemented.
