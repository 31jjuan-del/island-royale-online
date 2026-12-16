# Island Royale Online

Servidor Express/Socket.IO y cliente Three.js integrado de Island Royale
Online. El cliente original, `Island_Royale_Animaciones_Pro.html`, se sirve junto
a `three.min.js` y mantiene mapa, bots, loot, tormenta, avión, paracaídas,
animaciones y controles táctiles. Los jugadores humanos se sincronizan con
autoridad del servidor.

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
| `room:find` | `{}`; returns a joinable public room or `null` |
| `room:join` | `{ roomId?, inviteCode?, playerName, reconnectToken? }` |
| `room:start` / `room:finish` | Host-only lifecycle actions |
| `player:move` | `{ position, rotation, movement?, sequence }` |
| `player:action` | `{ actionId, action, payload? }` (allowlisted action names) |
| `combat:fire` | `{ actionId, weaponId, targetPlayerId }` |

Movement and actions broadcast as `player:updated` and `player:action`.
Lifecycle and combat events include `room:state`, `game:started`,
`game:finished`, `combat:hit`, and `player:eliminated`. Repeated action IDs are
not applied twice. Socket.IO player IDs and reconnect tokens are server-issued;
the token is a bearer secret and must not be shared.

## Browser multiplayer integration

The main HTML loads `three.min.js` and `/socket.io/socket.io.js` from this
server. Pressing JUGAR joins a public room or creates one, starts the match,
and synchronizes human player transforms at 20 Hz. Remote players use the
original character factory and animation system.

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

Weapon rules must be filled with the **original game's** weapon IDs, damage,
range, and cooldown before enabling combat in a production build. With no
configured weapon rule, fire requests are rejected. The server applies damage,
shield absorption, elimination, and last-player-standing termination, checking
that the target is another connected player in the same room and within the
configured range. It cannot verify line of sight, projectile travel, hitboxes,
or other original-game-specific rules without that game's simulation.

Movement validates finite bounded coordinates, monotonic sequences, and a
configurable generic speed bound. Tune `maxMovementSpeed` in the server
integration to the actual game's movement rules. Defaults are safe protocol
scaffolding, not claims about the original game.

## Configuration and deployment

See [.env.example](./.env.example). `CLIENT_ORIGIN` should be set to the
deployed game's exact origin; `*` is only a development default. Rooms and
player state are currently in-memory and are lost on restart; use a shared
store/adapter before running multiple Render instances. The included
[render.yaml](./render.yaml) builds with `npm install && npm run build`, starts
with `npm start`, and uses `/api/health` for health checks.

## Current limits

- Room state is in-memory and is lost on server restart; cross-instance
  matchmaking requires a shared store before horizontal scaling.
- Bots and loot remain client-side game simulation. Human combat and room
  state are server-authoritative.
- Server fire validation includes room membership, range, cooldown, aim cone,
  and target/attacker state, while map-level line-of-sight remains a renderer
  responsibility until the server receives the collision model.
