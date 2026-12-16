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
| `room:join` | `{ roomId?, inviteCode?, playerName, reconnectToken? }`; returns the room's real `inviteCode` and can join in-progress rooms |
| `room:start` / `room:finish` | Host-only lifecycle actions; start requires two connected players |
| `player:spawn` | Server registers the aircraft corridor spawn before movement |
| `player:move` | `{ position, rotation, movement?, sequence }` after server spawn |
| `player:air-state` | `{ airState: "dive" \| "chute" \| "landed" }`; validates flight phases and landing height |
| `player:action` | `{ actionId, action, payload? }` (allowlisted action names) |
| `combat:fire` | `{ actionId, weaponId, origin, direction }`; server ray-tests players and bots and consumes magazine ammo |
| `loot:open` / `loot:pickup` | Server validates chest/item availability and player distance |
| `inventory:select-weapon` / `inventory:reload` / `inventory:use` | Server-owned weapon, ammunition, reload and consumable state |

Movement and actions broadcast as `player:updated` and `player:action`.
Lifecycle and combat events include `room:state`, `game:starting`,
`game:started`, `game:start_cancelled`, `game:finished`, `player:spawned`,
`player:air-state`, `storm:state`, `player:health`, `combat:hit`, and
`player:eliminated`. Room snapshots include `minPlayersToStart`,
`worldSeed`, `aircraftRoute`,
`startedAt`, storm, 14 bots, chests, remaining loot, and player inventories.
Bots update through `bots:state`; loot/inventory changes use `loot:state`,
`loot:opened`, and `inventory:state`. Repeated combat action IDs are not
applied twice. Socket.IO player IDs and reconnect tokens are server-issued;
the token is a bearer secret and must not be shared.

## Browser multiplayer integration

The main HTML loads `three.min.js` and `/socket.io/socket.io.js` from this
server. MULTIJUGADOR opens the lobby, where players can create a private room,
quick-match into a public room, or join with its invite code. The lobby shows
the server-returned invite code, copy/share actions, connection state, live
player roster and connected-player count. The host can start once the server's
`minPlayersToStart` threshold is met. The server announces `waiting`, `starting`,
`in_progress`, and `finished` states. The page reloads once with the room's
seed so the original map generator creates matching terrain, buildings, trees,
rocks, and initial bot/loot placements. Aircraft route and start timestamp are
shared; jump, parachute, and landing phases are validated and broadcast.
Storm timing, radius, and damage are server-owned. Players register their
flight spawn with `player:spawn`, then send movement at 20 Hz. Reconnect
credentials are held in `sessionStorage` for the lifetime of the browser tab
and the main client reclaims its existing player record instead of creating a
duplicate. Multiplayer rooms simulate exactly 14 bots on the server and send
their shared flight, movement, behavior, health, and elimination snapshots;
the browser reuses the original bot models and parachute/character animations
as presentation only. Seeded server chests, their drops, pickups, player
weapon magazines/reserves, reload completion, and consumables are authoritative.
JUGAR SOLO retains the original local bot and loot simulation.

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
and last-player-standing termination. It checks shooter status, selected
weapon, server-owned ammunition/cooldown, shot origin, normalized aim, range,
and server-side intersections with human/bot hit volumes. It still cannot
authoritatively verify line of sight, projectile travel, or collision with
generated buildings, trees, and rocks.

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
- Bot AI is one server simulation per room and selects the nearest eligible
  landed human. It preserves the original 14-bot patrol/chase/attack, storm
  damage, aircraft drop, parachute, health, and reward flow, but cannot use the
  original client-only `block`/`exposed` raycasts. Bot sight/aim can therefore
  differ from the original and a bot may shoot through scenery.
- Multiplayer chest positions use a server-seeded stream and converge in every
  client snapshot; opening, each unique drop, pickup distance, ammo, reload,
  weapon selection, and consumable effects are server-owned. The original game
  has no ground weapon drops: both configured starting weapons remain in the
  inventory and ammo pickups feed them. JUGAR SOLO keeps the original
  client-generated loot.
- Player shots and bot shots are validated against server-known entity
  positions, but the server still lacks the exact generated obstacle geometry.
  Hitscan line of sight through buildings, rocks, or trees is not authoritative
  and remains a known fairness limitation.
- The server owns storm radius/timing and storm damage, and owns the aircraft
  route/timeline and player air-phase transitions. Player flight physics still
  runs on the client and is bounded by the existing movement validator.
- The server does not yet have the exact generated obstacle geometry. It cannot
  authoritatively validate line of sight or collisions with buildings, rocks,
  or trees; local scenery raycasts remain non-authoritative.
- Session storage is tab-scoped and JavaScript-readable, not an HttpOnly secret
  store. Reconnection is supported within the grace window; long-term account
  authentication is not implemented.

## Bots & Loot 0.4.0 integration constraints

The original browser AI is coupled to a single local `pl` player, local
Three.js obstacle raycasts (`block`/`exposed`), and client-side random draws.
The same inline script owns the original bot models/animations, weapon input,
and solo loot flow. 0.4.0 separates the multiplayer room state and AI into the
server while reusing those models and solo functions for rendering/local play.
The client-only obstacle raycasts have not been ported: server-side entity
damage works, but exact original visibility and occlusion cannot be preserved
until the generated collision geometry is extracted and shared.
