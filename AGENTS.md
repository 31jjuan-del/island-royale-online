# Project notes

## Multiplayer room/join semantics
- A valid `reconnectToken` (server-issued bearer secret) bypasses the private-room `inviteCode` requirement in `joinRoom`. This is intentional: the client reconnects after the worldSeed page reload with only `roomId` + `reconnectToken` (it does not persist the invite code in sessionStorage). Do not re-add the invite-code check before the reconnect branch.
- Rooms are in-memory; lost on server restart. Reconnect grace window is `RECONNECT_GRACE_MS` (default 30s).
- `npm test` can OOM if run with default concurrency; use `CI=1 npx tsx --test --test-concurrency=1 tests/gameServer.test.ts`.

## Bot AI (v0.5.0)
- Bots can target and damage other bots (`targetBotId` field in `BotSnapshot`). Bot-vs-bot combat is server-authoritative; clients receive `bot:health` and `bot:shot` events.
- Bot target selection: players first, then other alive bots, within 50 units. Re-evaluated every tick.
- Line-of-sight check before shooting: terrain occlusion blocks shots.
- Balanced stats: patrol speed 2.5, chase speed 3.5, detection range 50, attack range 14, fire interval 800-1500ms, hit chance 0.05-0.45 based on distance.
- Landing tolerance: server accepts `player:air-state: landed` if within 10 units of terrain (was 6). Client sends a final `player:move` before requesting landing transition.
