# Project notes

## Multiplayer room/join semantics
- A valid `reconnectToken` (server-issued bearer secret) bypasses the private-room `inviteCode` requirement in `joinRoom`. This is intentional: the client reconnects after the worldSeed page reload with only `roomId` + `reconnectToken` (it does not persist the invite code in sessionStorage). Do not re-add the invite-code check before the reconnect branch.
- Rooms are in-memory; lost on server restart. Reconnect grace window is `RECONNECT_GRACE_MS` (default 30s).
- `npm test` can OOM if run with default concurrency; use `CI=1 npx tsx --test --test-concurrency=1 tests/gameServer.test.ts`.
