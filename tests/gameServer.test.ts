import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { io as createClient, type Socket } from "socket.io-client";
import { createGameServer } from "../server/gameServer.js";

const servers: Array<ReturnType<typeof createGameServer>> = [];
const clients: Socket[] = [];

async function setup(options: Parameters<typeof createGameServer>[0] = {}) {
  const game = createGameServer({ reconnectGraceMs: 100, ...options });
  servers.push(game);
  await new Promise<void>((resolve) => game.httpServer.listen(0, resolve));
  const address = game.httpServer.address();
  assert(address && typeof address !== "string");
  return { game, url: `http://127.0.0.1:${address.port}` };
}

async function client(url: string) {
  const socket = createClient(url, { autoConnect: false, reconnection: false });
  clients.push(socket);
  await new Promise<void>((resolve, reject) => {
    socket.once("connect", resolve);
    socket.once("connect_error", reject);
    socket.connect();
  });
  return socket;
}

function emitAck<T extends Record<string, unknown>>(socket: Socket, event: string, payload: unknown): Promise<T> {
  return new Promise((resolve, reject) => {
    socket.timeout(1500).emit(event, payload, (error: Error | null, response: T) => {
      if (error) reject(error);
      else if (!response?.ok) reject(new Error((response as { error?: { message?: string } }).error?.message));
      else resolve(response);
    });
  });
}

function nextEvent<T>(socket: Socket, event: string): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      socket.off(event, listener);
      reject(new Error(`Timed out waiting for ${event}`));
    }, 1500);
    const listener = (payload: T) => {
      clearTimeout(timer);
      resolve(payload);
    };
    socket.once(event, listener);
  });
}

afterEach(async () => {
  for (const socket of clients.splice(0)) socket.disconnect();
  for (const server of servers.splice(0)) await server.close();
});

test("HTTP health, OpenAPI, public room creation and private room hiding", async () => {
  const { url } = await setup();
  const health = await fetch(`${url}/api/health`);
  assert.equal(health.status, 200);
  assert.equal((await health.json()).status, "ok");

  const game = await fetch(`${url}/Island_Royale_Animaciones_Pro.html`);
  assert.equal(game.status, 200);
  assert.match(await game.text(), /Island Royale/);

  const docs = await fetch(`${url}/api/openapi.json`);
  assert.equal(docs.status, 200);
  assert.equal((await docs.json()).openapi, "3.1.0");

  const created = await fetch(`${url}/api/rooms`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ name: "Public lobby" })
  });
  assert.equal(created.status, 201);
  const room = await created.json();
  assert.equal(room.isPrivate, false);
  assert.equal(typeof room.inviteCode, "string");
  assert.equal((await (await fetch(`${url}/api/rooms`)).json()).rooms.length, 1);

  const privateResponse = await fetch(`${url}/api/rooms`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ name: "Private lobby", isPrivate: true })
  });
  assert.equal(privateResponse.status, 201);
  const privateRoom = await privateResponse.json();
  assert.equal((await (await fetch(`${url}/api/rooms`)).json()).rooms.length, 1);
  assert.equal((await fetch(`${url}/api/rooms/${privateRoom.id}`)).status, 404);
});

test("private invite joining, game start, movement synchronization and duplicate actions", async () => {
  const { url } = await setup();
  const host = await client(url);
  const guest = await client(url);
  const created = await emitAck<{ room: { id: string }; playerId: string; inviteCode: string }>(
    host, "room:create", { name: "Invite lobby", isPrivate: true, playerName: "Host" }
  );
  const refused = await new Promise<Record<string, unknown>>((resolve) => {
    guest.emit("room:join", { roomId: created.room.id, playerName: "Guest" }, resolve);
  });
  assert.equal(refused.ok, false);

  const joined = await emitAck<{ room: { id: string }; playerId: string }>(
    guest, "room:join", { inviteCode: created.inviteCode, playerName: "Guest" }
  );
  assert.equal(joined.room.id, created.room.id);
  await emitAck(host, "room:start", {});

  const updateReceived = nextEvent<{ id: string; position: { x: number }; sequence: number }>(guest, "player:updated");
  await emitAck(host, "player:move", {
    position: { x: 2, y: 0, z: 0 },
    rotation: { x: 0, y: 1, z: 0 },
    movement: { forward: true },
    sequence: 1
  });
  const update = await updateReceived;
  assert.equal(update.position.x, 2);
  assert.equal(update.sequence, 1);

  const first = await emitAck<{ duplicate: boolean }>(
    host, "player:action", { actionId: "once", action: "interact", payload: { item: "door" } }
  );
  const duplicate = await emitAck<{ duplicate: boolean }>(
    host, "player:action", { actionId: "once", action: "interact", payload: { item: "door" } }
  );
  assert.equal(first.duplicate, false);
  assert.equal(duplicate.duplicate, true);
});

test("configured combat applies shield before health, eliminates, and closes the match", async () => {
  const { url } = await setup({
    initialHealth: 20,
    initialShield: 10,
    weaponRules: { rifle: { damage: 25, range: 50, cooldownMs: 0 } }
  });
  const host = await client(url);
  const target = await client(url);
  const created = await emitAck<{ room: { id: string }; playerId: string }>(
    host, "room:create", { name: "Combat", playerName: "Shooter" }
  );
  const joined = await emitAck<{ playerId: string }>(
    target, "room:join", { roomId: created.room.id, playerName: "Target" }
  );
  await emitAck(host, "room:start", {});
  await emitAck(host, "player:move", {
    position: { x: 1, y: 0, z: 0 }, rotation: { x: 0, y: 0, z: 0 }, sequence: 0
  });

  const hit = nextEvent<{ targetId: string; health: number; shield: number }>(target, "combat:hit");
  await emitAck(host, "combat:fire", {
    actionId: "shot-1", weaponId: "rifle", targetPlayerId: joined.playerId
  });
  const hitResult = await hit;
  assert.equal(hitResult.targetId, joined.playerId);
  assert.equal(hitResult.health, 5);
  assert.equal(hitResult.shield, 0);

  const eliminated = nextEvent<{ playerId: string }>(target, "player:eliminated");
  const finished = nextEvent<{ reason: string }>(host, "game:finished");
  await emitAck(host, "combat:fire", {
    actionId: "shot-2", weaponId: "rifle", targetPlayerId: joined.playerId
  });
  assert.equal((await eliminated).playerId, joined.playerId);
  assert.equal((await finished).reason, "last_player_standing");
});

test("movement rejects invalid values, excessive speed and replayed sequences", async () => {
  const { url } = await setup();
  const host = await client(url);
  const created = await emitAck<{ room: { id: string } }>(
    host, "room:create", { name: "Validation", playerName: "Host" }
  );
  await emitAck(host, "room:start", {});
  const invalid = await new Promise<Record<string, unknown>>((resolve) => {
    host.emit("player:move", {
      position: { x: Number.NaN, y: 0, z: 0 },
      rotation: { x: 0, y: 0, z: 0 },
      sequence: 1
    }, resolve);
  });
  assert.equal(invalid.ok, false);

  const excessive = await new Promise<Record<string, unknown>>((resolve) => {
    host.emit("player:move", {
      position: { x: 1000, y: 0, z: 0 },
      rotation: { x: 0, y: 0, z: 0 },
      sequence: 1
    }, resolve);
  });
  assert.equal(excessive.ok, false);

  await emitAck(host, "player:move", {
    position: { x: 1, y: 0, z: 0 }, rotation: { x: 0, y: 0, z: 0 }, sequence: 2
  });
  const stale = await emitAck<{ ignored: boolean }>(host, "player:move", {
    position: { x: 1, y: 0, z: 0 }, rotation: { x: 0, y: 0, z: 0 }, sequence: 2
  });
  assert.equal(stale.ignored, true);
});

test("disconnected players can reclaim their slot using their reconnect token", async () => {
  const { url } = await setup();
  const host = await client(url);
  const guest = await client(url);
  const created = await emitAck<{ room: { id: string } }>(
    host, "room:create", { name: "Reconnect", playerName: "Host" }
  );
  const joined = await emitAck<{ playerId: string; reconnectToken: string }>(
    guest, "room:join", { roomId: created.room.id, playerName: "Guest" }
  );
  guest.disconnect();
  await new Promise((resolve) => setTimeout(resolve, 10));
  const replacement = await client(url);
  const rejoined = await emitAck<{ playerId: string; reconnected: boolean }>(
    replacement,
    "room:join",
    { roomId: created.room.id, playerName: "Guest", reconnectToken: joined.reconnectToken }
  );
  assert.equal(rejoined.playerId, joined.playerId);
  assert.equal(rejoined.reconnected, true);
});
