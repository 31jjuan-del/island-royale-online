import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { afterEach, test } from "node:test";
import { runInNewContext } from "node:vm";
import { io as createClient, type Socket } from "socket.io-client";
import { createGameServer } from "../server/gameServer.js";
import { createAircraftRoute, createSeededRandom, terrainHeight } from "../shared/worldSync.js";

const servers: Array<ReturnType<typeof createGameServer>> = [];
const clients: Socket[] = [];

async function setup(options: Parameters<typeof createGameServer>[0] = {}) {
  const game = createGameServer({ reconnectGraceMs: 100, startingCountdownMs: 10, ...options });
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

async function startGame(socket: Socket) {
  const started = nextEvent<{ status: string; players: unknown[]; startedAt: number | null }>(socket, "game:started");
  const response = await emitAck<{ status: string }>(socket, "room:start", {});
  assert.equal(response.status, "starting");
  return started;
}

async function spawnPlayer(socket: Socket, x = 0, yaw = 0) {
  return emitAck<{ spawned: boolean }>(socket, "player:spawn", {
    position: { x, y: 120, z: 0 },
    rotation: { x: 0, y: yaw, z: 0 }
  });
}

async function landPlayer(socket: Socket, x = 0, yaw = 0) {
  const ground = Math.max(0, terrainHeight(x, 0));
  await emitAck(socket, "player:move", {
    position: { x, y: ground + 1, z: 0 },
    rotation: { x: 0, y: yaw, z: 0 },
    sequence: 1
  });
  await emitAck(socket, "player:air-state", { airState: "dive" });
  await emitAck(socket, "player:air-state", { airState: "landed" });
  return ground + 1;
}

async function movePlayerToGround(socket: Socket, x: number, yaw = 0) {
  const y = Math.max(0, terrainHeight(x, 0)) + 1;
  await emitAck(socket, "player:move", {
    position: { x, y, z: 0 },
    rotation: { x: 0, y: yaw, z: 0 },
    sequence: 1
  });
  return y;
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
  assert.match(await game.text(), /client\/worldSeed\.js/);
  const browserSeed = await fetch(`${url}/client/worldSeed.js`);
  assert.equal(browserSeed.status, 200);
  assert.equal((await fetch(`${url}/three.min.js`)).status, 200);
  assert.equal((await fetch(`${url}/server/gameServer.ts`)).status, 404);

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
  const started = startGame(host);
  await spawnPlayer(host);
  await spawnPlayer(guest, 2);
  await started;

  const updateReceived = nextEvent<{ id: string; position: { x: number }; sequence: number }>(guest, "player:updated");
  await emitAck(host, "player:move", {
    position: { x: 2, y: 120, z: 0 },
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

test("room seed and server-generated aircraft route are identical for every connected client", async () => {
  const { url } = await setup();
  const host = await client(url);
  const guest = await client(url);
  const otherHost = await client(url);
  const created = await emitAck<{
    room: { id: string; worldSeed: number; aircraftRoute: { start: object; end: object; durationMs: number } }
  }>(host, "room:create", { name: "Seeded island", playerName: "Host" });
  const joined = await emitAck<{
    room: { worldSeed: number; aircraftRoute: { start: object; end: object; durationMs: number } }
  }>(guest, "room:join", { roomId: created.room.id, playerName: "Guest" });

  assert.ok(Number.isSafeInteger(created.room.worldSeed) && created.room.worldSeed > 0);
  assert.equal(joined.room.worldSeed, created.room.worldSeed);
  assert.deepEqual(joined.room.aircraftRoute, created.room.aircraftRoute);
  assert.deepEqual(created.room.aircraftRoute, createAircraftRoute(created.room.worldSeed));
  const otherRoom = await emitAck<{ room: { worldSeed: number } }>(
    otherHost, "room:create", { name: "Another island", playerName: "Other" }
  );
  assert.notEqual(otherRoom.room.worldSeed, created.room.worldSeed);
  const random = createSeededRandom(42);
  assert.deepEqual([random(), random(), random()], [
    0.6011037519201636,
    0.44829055899754167,
    0.8524657934904099
  ]);
  const browserContext: { createIslandRandom?: (seed: number) => () => number } = {};
  runInNewContext(readFileSync("client/worldSeed.js", "utf8"), browserContext);
  const browserRandom = browserContext.createIslandRandom?.(42);
  assert.ok(browserRandom);
  assert.deepEqual([browserRandom(), browserRandom(), browserRandom()], [
    0.6011037519201636,
    0.44829055899754167,
    0.8524657934904099
  ]);
});

test("aircraft launch and landing transitions are server-validated and broadcast", async () => {
  const { url } = await setup({ maxMovementSpeed: 5000 });
  const host = await client(url);
  const guest = await client(url);
  const created = await emitAck<{ room: { id: string } }>(
    host, "room:create", { name: "Flight phase", playerName: "Host" }
  );
  await emitAck(guest, "room:join", { roomId: created.room.id, playerName: "Guest" });
  const started = startGame(host);
  await spawnPlayer(host);
  await spawnPlayer(guest, 2);
  const game = await started;
  assert.equal(game.startedAt !== null, true);
  const airborneShot = await new Promise<Record<string, unknown>>((resolve) => {
    host.emit("combat:fire", {}, resolve);
  });
  assert.equal(airborneShot.ok, false);
  const falseLanding = await new Promise<Record<string, unknown>>((resolve) => {
    host.emit("player:air-state", { airState: "landed" }, resolve);
  });
  assert.equal(falseLanding.ok, false);
  await movePlayerToGround(host, 0);

  const invalid = await new Promise<Record<string, unknown>>((resolve) => {
    host.emit("player:air-state", { airState: "chute" }, resolve);
  });
  assert.equal(invalid.ok, false);

  const dive = nextEvent<{ playerId: string; airState: string }>(guest, "player:air-state");
  await emitAck(host, "player:air-state", { airState: "dive" });
  assert.equal((await dive).airState, "dive");
  const chute = nextEvent<{ playerId: string; airState: string }>(guest, "player:air-state");
  await emitAck(host, "player:air-state", { airState: "chute" });
  assert.equal((await chute).airState, "chute");
  const landed = nextEvent<{ playerId: string; airState: string }>(guest, "player:air-state");
  await emitAck(host, "player:air-state", { airState: "landed" });
  assert.equal((await landed).airState, "landed");
});

test("storm phase and server-owned damage are shared with multiple clients", async () => {
  const { url } = await setup({
    worldTickMs: 20,
    aircraftDurationMs: 0,
    stormStartDelayMs: 0,
    initialStormRadius: 18
  });
  const host = await client(url);
  const guest = await client(url);
  const created = await emitAck<{ room: { id: string } }>(
    host, "room:create", { name: "Storm sync", playerName: "Outside" }
  );
  await emitAck(guest, "room:join", { roomId: created.room.id, playerName: "Inside" });
  const started = startGame(host);
  await spawnPlayer(host, 200);
  await spawnPlayer(guest, 0);
  await started;

  const outsideDamage = nextEvent<{ playerId: string; health: number; source: string }>(host, "player:health");
  const hostStorm = nextEvent<{ radius: number; center: { x: number; z: number } }>(host, "storm:state");
  const guestStorm = nextEvent<{ radius: number; center: { x: number; z: number } }>(guest, "storm:state");
  const damage = await outsideDamage;
  assert.equal(damage.source, "storm");
  assert.ok(damage.health < 100);
  assert.deepEqual(await hostStorm, await guestStorm);
});

test("configured combat applies shield before health, eliminates, and closes the match", async () => {
  const { url } = await setup({
    initialHealth: 20,
    initialShield: 10,
    maxMovementSpeed: 5000,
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
  const started = startGame(host);
  await spawnPlayer(host, 0, -Math.PI / 2);
  await spawnPlayer(target, 2);
  await started;
  const hostGround = await landPlayer(host, 0, -Math.PI / 2);
  await movePlayerToGround(target, 2);
  await emitAck(target, "player:air-state", { airState: "dive" });
  await emitAck(target, "player:air-state", { airState: "landed" });

  const hit = nextEvent<{ targetId: string; health: number; shield: number }>(target, "combat:hit");
  await emitAck(host, "combat:fire", {
    actionId: "shot-1", weaponId: "rifle", targetPlayerId: joined.playerId,
    origin: { x: 0, y: hostGround + 1.2, z: 0 }, direction: { x: 1, y: 0, z: 0 }
  });
  const hitResult = await hit;
  assert.equal(hitResult.targetId, joined.playerId);
  assert.equal(hitResult.health, 5);
  assert.equal(hitResult.shield, 0);

  const eliminated = nextEvent<{ playerId: string }>(target, "player:eliminated");
  const finished = nextEvent<{ reason: string }>(host, "game:finished");
  await emitAck(host, "combat:fire", {
    actionId: "shot-2", weaponId: "rifle", targetPlayerId: joined.playerId,
    origin: { x: 0, y: hostGround + 1.2, z: 0 }, direction: { x: 1, y: 0, z: 0 }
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
  const guest = await client(url);
  await emitAck(guest, "room:join", { roomId: created.room.id, playerName: "Guest" });
  const started = startGame(host);
  const beforeSpawn = await new Promise<Record<string, unknown>>((resolve) => {
    host.emit("player:move", {
      position: { x: 1, y: 120, z: 0 }, rotation: { x: 0, y: 0, z: 0 }, sequence: 1
    }, resolve);
  });
  assert.equal(beforeSpawn.ok, false);
  await spawnPlayer(host);
  await spawnPlayer(guest, 2);
  await started;
  const invalid = await new Promise<Record<string, unknown>>((resolve) => {
    host.emit("player:move", {
      position: { x: Number.NaN, y: 0, z: 0 },
      rotation: { x: 0, y: 0, z: 0 },
      sequence: 1
    }, resolve);
  });
  assert.equal(invalid.ok, false);

  const excessiveTurn = await new Promise<Record<string, unknown>>((resolve) => {
    host.emit("player:move", {
      position: { x: 0, y: 120, z: 0 },
      rotation: { x: 0, y: 3, z: 0 },
      sequence: 1
    }, resolve);
  });
  assert.equal(excessiveTurn.ok, false);

  const excessive = await new Promise<Record<string, unknown>>((resolve) => {
    host.emit("player:move", {
      position: { x: 1000, y: 0, z: 0 },
      rotation: { x: 0, y: 0, z: 0 },
      sequence: 1
    }, resolve);
  });
  assert.equal(excessive.ok, false);

  await emitAck(host, "player:move", {
    position: { x: 1, y: 120, z: 0 }, rotation: { x: 0, y: 0, z: 0 }, sequence: 2
  });
  const stale = await emitAck<{ ignored: boolean }>(host, "player:move", {
    position: { x: 1, y: 120, z: 0 }, rotation: { x: 0, y: 0, z: 0 }, sequence: 2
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

test("aircraft spawn establishes the server baseline before movement is checked", async () => {
  const { url } = await setup();
  const host = await client(url);
  const guest = await client(url);
  const created = await emitAck<{ room: { id: string } }>(
    host, "room:create", { name: "Aircraft spawn", playerName: "Host" }
  );
  await emitAck(guest, "room:join", { roomId: created.room.id, playerName: "Guest" });
  const started = startGame(host);
  const spawn = await emitAck<{ player: { position: { x: number; y: number; z: number }; spawned: boolean } }>(
    host, "player:spawn", {
      position: { x: -180, y: 120, z: -100 },
      rotation: { x: -0.2, y: 1.1, z: 0 }
    }
  );
  assert.equal(spawn.player.spawned, true);
  assert.deepEqual(spawn.player.position, { x: -180, y: 120, z: -100 });
  await started;
  const moved = await emitAck<{ sequence: number }>(host, "player:move", {
    position: { x: -179, y: 120, z: -100 },
    rotation: { x: -0.2, y: 1.1, z: 0 },
    sequence: 0
  });
  assert.equal(moved.sequence, 0);
});

test("host cannot start alone; starting state waits for enough players and admits late joiners", async () => {
  const { url } = await setup();
  const host = await client(url);
  const created = await emitAck<{ room: { id: string; status: string; players: Array<{ health: number; shield: number }> } }>(
    host, "room:create", { name: "Waiting room", playerName: "Host" }
  );
  assert.equal(created.room.status, "waiting");
  assert.equal(created.room.players[0]?.health, 100);
  assert.equal(created.room.players[0]?.shield, 0);
  const refused = await new Promise<Record<string, unknown>>((resolve) => {
    host.emit("room:start", {}, resolve);
  });
  assert.equal(refused.ok, false);

  const guest = await client(url);
  await emitAck(guest, "room:join", { roomId: created.room.id, playerName: "Guest" });
  const started = await startGame(host);
  assert.equal((await started).status, "in_progress");

  const lateJoiner = await client(url);
  const late = await emitAck<{ room: { id: string; status: string }; playerId: string }>(
    lateJoiner, "room:join", { roomId: created.room.id, playerName: "Latecomer" }
  );
  assert.equal(late.room.id, created.room.id);
  assert.equal(late.room.status, "in_progress");
});

test("a disconnect during the countdown cancels the start back to waiting", async () => {
  const { url } = await setup({ startingCountdownMs: 80 });
  const host = await client(url);
  const guest = await client(url);
  const created = await emitAck<{ room: { id: string } }>(
    host, "room:create", { name: "Countdown cancellation", playerName: "Host" }
  );
  await emitAck(guest, "room:join", { roomId: created.room.id, playerName: "Guest" });
  const cancelled = nextEvent<{ roomId: string }>(host, "game:start_cancelled");
  await emitAck<{ status: string }>(host, "room:start", {});
  const waitingState = new Promise<{ status: string }>((resolve) => {
    const listener = (snapshot: { status: string }) => {
      if (snapshot.status !== "waiting") return;
      host.off("room:state", listener);
      resolve(snapshot);
    };
    host.on("room:state", listener);
  });
  guest.disconnect();
  assert.equal((await cancelled).roomId, created.room.id);
  assert.equal((await waitingState).status, "waiting");
});

test("the match finishes for the remaining player after a disconnect grace period", async () => {
  const { url } = await setup({ reconnectGraceMs: 20 });
  const host = await client(url);
  const guest = await client(url);
  const created = await emitAck<{ room: { id: string }; playerId: string }>(
    host, "room:create", { name: "Disconnect finish", playerName: "Host" }
  );
  await emitAck(guest, "room:join", { roomId: created.room.id, playerName: "Guest" });
  const started = startGame(host);
  await spawnPlayer(host);
  await spawnPlayer(guest, 2);
  await started;
  const finished = nextEvent<{ reason: string; winnerId: string }>(host, "game:finished");
  guest.disconnect();
  const result = await finished;
  assert.equal(result.reason, "last_player_standing");
  assert.equal(result.winnerId, created.playerId);
});

test("eliminated players cannot fire, move, or emit gameplay actions", async () => {
  const { url } = await setup({
    initialHealth: 1,
    maxMovementSpeed: 5000,
    weaponRules: { rifle: { damage: 5, range: 50, cooldownMs: 0 } }
  });
  const shooter = await client(url);
  const target = await client(url);
  const third = await client(url);
  const created = await emitAck<{ room: { id: string }; playerId: string }>(
    shooter, "room:create", { name: "Elimination guard", playerName: "Shooter" }
  );
  const victim = await emitAck<{ playerId: string }>(
    target, "room:join", { roomId: created.room.id, playerName: "Victim" }
  );
  await emitAck(third, "room:join", { roomId: created.room.id, playerName: "Third" });
  const started = startGame(shooter);
  await spawnPlayer(shooter, 0, -Math.PI / 2);
  await spawnPlayer(target, 1);
  await spawnPlayer(third, 2);
  await started;
  const shooterGround = await landPlayer(shooter, 0, -Math.PI / 2);
  await movePlayerToGround(target, 1);
  await movePlayerToGround(third, 2);

  const eliminated = nextEvent<{ playerId: string }>(target, "player:eliminated");
  await emitAck(shooter, "combat:fire", {
    actionId: "lethal-shot",
    weaponId: "rifle",
    targetPlayerId: victim.playerId,
    origin: { x: 0, y: shooterGround + 1.2, z: 0 },
    direction: { x: 1, y: 0, z: 0 }
  });
  assert.equal((await eliminated).playerId, victim.playerId);

  const deadShot = await new Promise<Record<string, unknown>>((resolve) => {
    target.emit("combat:fire", {
      actionId: "after-death",
      weaponId: "rifle",
      targetPlayerId: created.playerId,
      origin: { x: 1, y: 121.2, z: 0 },
      direction: { x: -1, y: 0, z: 0 }
    }, resolve);
  });
  assert.equal(deadShot.ok, false);

  const deadMove = await new Promise<Record<string, unknown>>((resolve) => {
    target.emit("player:move", {
      position: { x: 1, y: 120, z: 0 },
      rotation: { x: 0, y: 0, z: 0 },
      sequence: 1
    }, resolve);
  });
  assert.equal(deadMove.ok, false);
  const deadAction = await new Promise<Record<string, unknown>>((resolve) => {
    target.emit("player:action", { actionId: "dead-interact", action: "interact" }, resolve);
  });
  assert.equal(deadAction.ok, false);
});

test("fire requires a valid server-relative origin and normalized aim direction", async () => {
  const { url } = await setup({
    maxMovementSpeed: 5000,
    weaponRules: { rifle: { damage: 5, range: 50, cooldownMs: 0 } }
  });
  const shooter = await client(url);
  const target = await client(url);
  const created = await emitAck<{ room: { id: string } }>(
    shooter, "room:create", { name: "Aim validation", playerName: "Shooter" }
  );
  const victim = await emitAck<{ playerId: string }>(
    target, "room:join", { roomId: created.room.id, playerName: "Target" }
  );
  const started = startGame(shooter);
  await spawnPlayer(shooter);
  await spawnPlayer(target, 2);
  await started;
  await landPlayer(shooter);
  await movePlayerToGround(target, 2);
  await emitAck(target, "player:air-state", { airState: "dive" });
  await emitAck(target, "player:air-state", { airState: "landed" });

  const invalid = await new Promise<Record<string, unknown>>((resolve) => {
    shooter.emit("combat:fire", {
      actionId: "bad-aim",
      weaponId: "rifle",
      targetPlayerId: victim.playerId,
      origin: { x: 0, y: 121.2, z: 0 },
      direction: { x: 1, y: 0, z: 0 }
    }, resolve);
  });
  assert.equal(invalid.ok, false);
});

test("rejoining an in-progress match restores the same server player without duplication", async () => {
  const { url } = await setup();
  const host = await client(url);
  const guest = await client(url);
  const created = await emitAck<{ room: { id: string }; playerId: string }>(
    host, "room:create", { name: "Resume match", playerName: "Host" }
  );
  const joined = await emitAck<{ playerId: string; reconnectToken: string }>(
    guest, "room:join", { roomId: created.room.id, playerName: "Guest" }
  );
  const started = startGame(host);
  await spawnPlayer(host);
  await spawnPlayer(guest, 2);
  await started;
  guest.disconnect();
  await new Promise((resolve) => setTimeout(resolve, 10));

  const replacement = await client(url);
  const restored = await emitAck<{
    playerId: string;
    reconnected: boolean;
    room: { status: string; players: Array<{ id: string; spawned: boolean }> };
  }>(replacement, "room:join", {
    roomId: created.room.id,
    playerName: "Guest",
    reconnectToken: joined.reconnectToken
  });
  assert.equal(restored.reconnected, true);
  assert.equal(restored.playerId, joined.playerId);
  assert.equal(restored.room.status, "in_progress");
  assert.equal(restored.room.players.filter((player) => player.id === joined.playerId).length, 1);
  assert.equal(restored.room.players.find((player) => player.id === joined.playerId)?.spawned, true);
});

test("a connected socket cannot create or join duplicate player records", async () => {
  const { url } = await setup();
  const host = await client(url);
  const created = await emitAck<{ room: { id: string } }>(
    host, "room:create", { name: "No duplicates", playerName: "Host" }
  );
  const secondRoom = await new Promise<Record<string, unknown>>((resolve) => {
    host.emit("room:create", { name: "Duplicate room", playerName: "Host" }, resolve);
  });
  assert.equal(secondRoom.ok, false);
  const duplicateJoin = await new Promise<Record<string, unknown>>((resolve) => {
    host.emit("room:join", { roomId: created.room.id, playerName: "Host again" }, resolve);
  });
  assert.equal(duplicateJoin.ok, false);
});
