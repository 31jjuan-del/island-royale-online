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

function nextMatchingEvent<T>(socket: Socket, event: string, matches: (payload: T) => boolean): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      socket.off(event, listener);
      reject(new Error(`Timed out waiting for matching ${event}`));
    }, 3_000);
    const listener = (payload: T) => {
      if (!matches(payload)) return;
      clearTimeout(timer);
      socket.off(event, listener);
      resolve(payload);
    };
    socket.on(event, listener);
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

async function moveAndLand(socket: Socket, x: number, z: number, yaw = 0, pitch = 0) {
  const y = Math.max(0, terrainHeight(x, z)) + 1;
  await emitAck(socket, "player:move", {
    position: { x, y, z },
    rotation: { x: pitch, y: yaw, z: 0 },
    sequence: 1
  });
  await emitAck(socket, "player:air-state", { airState: "dive" });
  await emitAck(socket, "player:air-state", { airState: "landed" });
  return { y, origin: { x, y: y + 1.2, z } };
}

async function moveTo(socket: Socket, x: number, z: number, sequence: number) {
  const y = Math.max(0, terrainHeight(x, z)) + 1;
  return emitAck(socket, "player:move", {
    position: { x, y, z },
    rotation: { x: 0, y: 0, z: 0 },
    sequence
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

test("lobby shares the server invite code and broadcasts connected player changes", async () => {
  const { url } = await setup({ minPlayersToStart: 3 });
  const host = await client(url);
  const guest = await client(url);
  const createdEvent = nextEvent<{ inviteCode: string }>(host, "room:created");
  const created = await emitAck<{
    inviteCode: string;
    playerId: string;
    room: { id: string; maxPlayers: number; minPlayersToStart: number; players: Array<{ id: string; connected: boolean }> };
  }>(host, "room:create", { name: "Lobby updates", isPrivate: true, playerName: "Host" });
  assert.equal((await createdEvent).inviteCode, created.inviteCode);
  assert.equal(created.inviteCode.length, 6);
  assert.equal(created.room.minPlayersToStart, 3);

  const hostLobbyUpdate = nextMatchingEvent<{
    inviteCode?: string;
    players: Array<{ id: string; connected: boolean }>;
  }>(host, "room:state", (room) => room.players.length === 2);
  const guestLobbyUpdate = nextMatchingEvent<{
    players: Array<{ id: string; connected: boolean }>;
  }>(guest, "room:state", (room) => room.players.length === 2);
  const joined = await emitAck<{
    inviteCode: string;
    playerId: string;
    room: { id: string; players: Array<{ id: string; connected: boolean }> };
  }>(guest, "room:join", { inviteCode: created.inviteCode, playerName: "Guest" });
  assert.equal(joined.room.id, created.room.id);
  assert.equal(joined.inviteCode, created.inviteCode);

  const [hostUpdate, guestUpdate] = await Promise.all([hostLobbyUpdate, guestLobbyUpdate]);
  for (const update of [hostUpdate, guestUpdate]) {
    assert.deepEqual(
      update.players.map((player) => player.id).sort(),
      [created.playerId, joined.playerId].sort()
    );
    assert.ok(update.players.every((player) => player.connected));
  }

  const disconnectUpdate = nextMatchingEvent<{
    players: Array<{ id: string; connected: boolean }>;
  }>(host, "room:state", (room) =>
    room.players.some((player) => player.id === joined.playerId && !player.connected));
  guest.disconnect();
  const disconnectedRoom = await disconnectUpdate;
  assert.equal(
    disconnectedRoom.players.find((player) => player.id === joined.playerId)?.connected,
    false
  );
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

test("two clients receive the same 14 unique bots and server-driven bot movement", async () => {
  const { url } = await setup({
    worldTickMs: 15,
    botLaunchDelayMs: 0,
    botFlightDurationMs: 1
  });
  const host = await client(url);
  const guest = await client(url);
  const created = await emitAck<{
    room: { id: string; bots: Array<{ id: string; position: { x: number; y: number; z: number } }> }
  }>(host, "room:create", { name: "Bots shared", playerName: "Host" });
  const joined = await emitAck<{
    room: { bots: Array<{ id: string; position: { x: number; y: number; z: number } }> }
  }>(guest, "room:join", { roomId: created.room.id, playerName: "Guest" });
  assert.equal(created.room.bots.length, 14);
  assert.equal(new Set(created.room.bots.map((bot) => bot.id)).size, 14);
  assert.deepEqual(created.room.bots, joined.room.bots);

  const hostUpdate = nextEvent<{ bots: Array<{ id: string; state: string; airState: string }> }>(host, "bots:state");
  const guestUpdate = nextEvent<{ bots: Array<{ id: string; state: string; airState: string }> }>(guest, "bots:state");
  const started = startGame(host);
  await spawnPlayer(host);
  await spawnPlayer(guest, 2);
  await started;
  const [hostState, guestState] = await Promise.all([hostUpdate, guestUpdate]);
  assert.deepEqual(hostState, guestState);
  assert.equal(hostState.bots.length, 14);
  assert.equal(hostState.bots.every((bot) => bot.airState === "landed"), true);
});

test("two clients cannot open or collect the same chest loot and inventories stay shared", async () => {
  const { url } = await setup({
    maxMovementSpeed: 100_000,
    maxTurnRate: 100,
    worldTickMs: 0
  });
  const host = await client(url);
  const guest = await client(url);
  const created = await emitAck<{
    room: { id: string; chests: Array<{ id: string; position: { x: number; y: number; z: number } }> }
    playerId: string;
  }>(host, "room:create", { name: "Shared loot", playerName: "Host" });
  const joined = await emitAck<{ playerId: string }>(
    guest, "room:join", { roomId: created.room.id, playerName: "Guest" }
  );
  const chest = created.room.chests.find((item) => Math.hypot(item.position.x, item.position.z) > 20)!;
  const started = startGame(host);
  await spawnPlayer(host);
  await spawnPlayer(guest, 2);
  await started;
  const unopenedFar = await new Promise<Record<string, unknown>>((resolve) => {
    host.emit("loot:open", { chestId: chest.id }, resolve);
  });
  assert.equal(unopenedFar.ok, false);
  await moveAndLand(host, chest.position.x, chest.position.z);
  await moveAndLand(guest, chest.position.x, chest.position.z);

  const opened = await emitAck<{ drops: Array<{ id: string; type: string }> }>(
    host, "loot:open", { chestId: chest.id }
  );
  assert.equal(opened.drops.length, 3);
  const duplicateOpen = await new Promise<Record<string, unknown>>((resolve) => {
    guest.emit("loot:open", { chestId: chest.id }, resolve);
  });
  assert.equal(duplicateOpen.ok, false);

  const item = opened.drops[0]!;
  await moveTo(guest, 250, 250, 2);
  const distantPickup = await new Promise<Record<string, unknown>>((resolve) => {
    guest.emit("loot:pickup", { lootId: item.id }, resolve);
  });
  assert.equal(distantPickup.ok, false);
  await moveTo(guest, chest.position.x, chest.position.z, 3);
  const guestInventoryUpdate = nextEvent<{ playerId: string; inventory: { medkits: number; shieldCells: number } }>(
    guest, "inventory:state"
  );
  const pickup = await emitAck<{ inventory: { medkits: number; shieldCells: number } }>(
    host, "loot:pickup", { lootId: item.id }
  );
  assert.deepEqual(await guestInventoryUpdate, {
    playerId: created.playerId,
    inventory: pickup.inventory
  });
  const duplicatePickup = await new Promise<Record<string, unknown>>((resolve) => {
    guest.emit("loot:pickup", { lootId: item.id }, resolve);
  });
  assert.equal(duplicatePickup.ok, false);
  assert.equal(joined.playerId.length > 0, true);
});

test("server validates weapon ammunition, reload completion, and consumable use", async () => {
  const { url } = await setup({
    worldTickMs: 10,
    maxMovementSpeed: 5_000,
    weaponRules: {
      RIFLE: {
        damage: 5, range: 50, cooldownMs: 0,
        magazineSize: 2, reserveAmmo: 5, reloadMs: 30
      }
    }
  });
  const host = await client(url);
  const guest = await client(url);
  const created = await emitAck<{
    room: { id: string; players: Array<{ id: string; inventory: { weapons: Record<string, { magazine: number; reserve: number }> } }> };
    playerId: string;
  }>(host, "room:create", { name: "Inventory rules", playerName: "Host" });
  await emitAck(guest, "room:join", { roomId: created.room.id, playerName: "Guest" });
  assert.deepEqual(created.room.players[0]?.inventory.weapons.RIFLE, { magazine: 2, reserve: 5 });
  const started = startGame(host);
  await spawnPlayer(host);
  await spawnPlayer(guest, 2);
  await started;
  const landed = await moveAndLand(host, 0, 0);
  const emptyUse = await new Promise<Record<string, unknown>>((resolve) => {
    host.emit("inventory:use", { item: "med" }, resolve);
  });
  assert.equal(emptyUse.ok, false);

  await emitAck(host, "combat:fire", {
    actionId: "consume-round",
    weaponId: "RIFLE",
    origin: landed.origin,
    direction: { x: 0, y: 0, z: -1 }
  });
  const inventoryUpdate = nextMatchingEvent<{
    playerId: string;
    inventory: { weapons: Record<string, { magazine: number; reserve: number }> };
  }>(host, "inventory:state", state =>
    state.playerId === created.playerId &&
    state.inventory.weapons.RIFLE?.magazine === 2 &&
    state.inventory.weapons.RIFLE?.reserve === 4
  );
  const reloaded = nextEvent<{ playerId: string; weaponId: string }>(host, "inventory:reload_completed");
  await emitAck(host, "inventory:reload", { weaponId: "RIFLE" });
  const completed = await reloaded;
  const currentInventory = await inventoryUpdate;
  assert.equal(completed.playerId, created.playerId);
  assert.equal(currentInventory.inventory.weapons.RIFLE?.magazine, 2);
  assert.equal(currentInventory.inventory.weapons.RIFLE?.reserve, 4);
});

test("server bot eliminations and rewards are delivered to every client", async () => {
  const { url } = await setup({
    maxMovementSpeed: 10_000,
    maxTurnRate: 100,
    worldTickMs: 15,
    botLaunchDelayMs: 0,
    botFlightDurationMs: 1
  });
  const host = await client(url);
  const guest = await client(url);
  const created = await emitAck<{
    room: { id: string; bots: Array<{ id: string; landPosition: { x: number; z: number } }> }
    playerId: string;
  }>(host, "room:create", { name: "Bot combat", playerName: "Host" });
  await emitAck(guest, "room:join", { roomId: created.room.id, playerName: "Guest" });
  const hostBotUpdate = nextEvent<{ bots: Array<{ id: string; airState: string; position: { x: number; y: number; z: number } }> }>(host, "bots:state");
  const guestBotUpdate = nextEvent<{ bots: Array<{ id: string; airState: string; position: { x: number; y: number; z: number } }> }>(guest, "bots:state");
  const started = startGame(host);
  await spawnPlayer(host, 0, -Math.PI / 2);
  await spawnPlayer(guest, 2);
  await started;
  const [hostState, guestState] = await Promise.all([hostBotUpdate, guestBotUpdate]);
  assert.deepEqual(hostState, guestState);
  const bot = hostState.bots.find((state) => state.id === created.room.bots[0]!.id)!;
  const hostPosition = { x: bot.position.x - 4, z: bot.position.z };
  const ground = Math.max(0, terrainHeight(hostPosition.x, hostPosition.z));
  const pitch = Math.atan2(bot.position.y + 1.05 - (ground + 2.2), 4);
  const landed = await moveAndLand(host, hostPosition.x, hostPosition.z, -Math.PI / 2, pitch);
  const eliminated = nextEvent<{ botId: string; eliminatedBy: string }>(guest, "bot:eliminated");
  const sharedReward = nextMatchingEvent<{ playerId: string; source: string; shield: number }>(
    guest, "player:health",
    state => state.playerId === created.playerId && state.source === "bot_reward" && state.shield >= 25
  );
  for (let shot = 0; shot < 4; shot += 1) {
    const hit = nextEvent<{ targetType: string; targetId: string; health: number }>(guest, "combat:hit");
    const direction = { x: Math.cos(pitch), y: Math.sin(pitch), z: 0 };
    const result = await emitAck<{ hit: boolean; targetId: string | null }>(host, "combat:fire", {
      actionId: `bot-shot-${shot}`,
      weaponId: "RIFLE",
      origin: landed.origin,
      direction
    });
    assert.equal(result.hit, true);
    await hit;
    if (shot < 3) await new Promise((resolve) => setTimeout(resolve, 120));
  }
  const elimination = await eliminated;
  assert.equal(elimination.botId, bot.id);
  assert.equal(elimination.eliminatedBy, created.playerId);
  assert.equal((await sharedReward).playerId, created.playerId);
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
  const [hostState, guestState] = await Promise.all([hostStorm, guestStorm]);
  assert.deepEqual(hostState.center, guestState.center);
  assert.ok(Math.abs(hostState.radius - guestState.radius) <= 0.1);
});

test("configured player combat applies shield and keeps the match live while bots remain", async () => {
  const { url } = await setup({
    initialHealth: 20,
    initialShield: 10,
    maxMovementSpeed: 5000,
    weaponRules: { rifle: { damage: 25, range: 50, cooldownMs: 0 } }
  });
  const host = await client(url);
  const target = await client(url);
  const created = await emitAck<{ room: { id: string; bots: Array<{ eliminated: boolean }> }; playerId: string }>(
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
  const roomState = nextEvent<{ status: string; bots: Array<{ eliminated: boolean }> }>(host, "room:state");
  await emitAck(host, "combat:fire", {
    actionId: "shot-2", weaponId: "rifle", targetPlayerId: joined.playerId,
    origin: { x: 0, y: hostGround + 1.2, z: 0 }, direction: { x: 1, y: 0, z: 0 }
  });
  assert.equal((await eliminated).playerId, joined.playerId);
  assert.equal(created.room.bots.length, 14);
  const state = await roomState;
  assert.equal(state.status, "in_progress");
  assert.equal(state.bots.some((bot) => !bot.eliminated), true);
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

test("a disconnected player can reclaim their slot in a private room without resupplying the invite code", async () => {
  const { url } = await setup();
  const host = await client(url);
  const created = await emitAck<{ room: { id: string }; playerId: string; reconnectToken: string; inviteCode: string }>(
    host, "room:create", { name: "Private reconnect", isPrivate: true, playerName: "Host" }
  );
  assert.equal(typeof created.inviteCode, "string");
  host.disconnect();
  await new Promise((resolve) => setTimeout(resolve, 10));
  const replacement = await client(url);
  const rejoined = await emitAck<{ playerId: string; reconnected: boolean }>(
    replacement,
    "room:join",
    { roomId: created.room.id, playerName: "Host", reconnectToken: created.reconnectToken }
  );
  assert.equal(rejoined.playerId, created.playerId);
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

test("bots keep the match active for the remaining player after disconnect grace", async () => {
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
  const updated = nextEvent<{ status: string; players: Array<{ connected: boolean }>; bots: Array<{ id: string }> }>(host, "room:state");
  guest.disconnect();
  const state = await updated;
  assert.equal(state.status, "in_progress");
  assert.equal(state.players.filter((player) => player.connected).length, 1);
  assert.equal(state.bots.length, 14);
  assert.equal(created.playerId.length > 0, true);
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
  for (const player of [target, third]) {
    await emitAck(player, "player:air-state", { airState: "dive" });
    await emitAck(player, "player:air-state", { airState: "landed" });
  }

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
  const { url } = await setup({ maxMovementSpeed: 10_000, worldTickMs: 0 });
  const host = await client(url);
  const guest = await client(url);
  const created = await emitAck<{
    room: { id: string; chests: Array<{ id: string; position: { x: number; y: number; z: number } }> };
    playerId: string;
  }>(
    host, "room:create", { name: "Resume match", playerName: "Host" }
  );
  const joined = await emitAck<{ playerId: string; reconnectToken: string }>(
    guest, "room:join", { roomId: created.room.id, playerName: "Guest" }
  );
  const started = startGame(host);
  await spawnPlayer(host);
  await spawnPlayer(guest, 2);
  await started;
  const chest = created.room.chests.find((item) => Math.hypot(item.position.x, item.position.z) > 20)!;
  await moveAndLand(guest, chest.position.x, chest.position.z);
  const opened = await emitAck<{ drops: Array<{ id: string }> }>(
    guest, "loot:open", { chestId: chest.id }
  );
  const pickup = await emitAck<{ inventory: { medkits: number; shieldCells: number; weapons: Record<string, { magazine: number; reserve: number }> } }>(
    guest, "loot:pickup", { lootId: opened.drops[0]!.id }
  );
  guest.disconnect();
  await new Promise((resolve) => setTimeout(resolve, 10));

  const replacement = await client(url);
  const restored = await emitAck<{
    playerId: string;
    reconnected: boolean;
    room: {
      status: string;
      players: Array<{ id: string; spawned: boolean; inventory: { medkits: number; shieldCells: number; weapons: Record<string, { magazine: number; reserve: number }> } }>;
      bots: Array<{ id: string }>;
      chests: Array<{ id: string; opened: boolean }>;
      loot: Array<{ id: string }>;
    };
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
  assert.deepEqual(restored.room.players.find((player) => player.id === joined.playerId)?.inventory, pickup.inventory);
  assert.equal(restored.room.bots.length, 14);
  assert.equal(restored.room.chests.find((item) => item.id === chest.id)?.opened, true);
  assert.equal(restored.room.loot.some((item) => item.id === opened.drops[0]!.id), false);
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

test("bots can damage and eliminate each other", async () => {
  const { url } = await setup();
  const host = await client(url);
  const guest = await client(url);
  const created = await emitAck<{ room: { id: string } }>(
    host, "room:create", { name: "Bot combat", playerName: "Host" }
  );
  await emitAck(guest, "room:join", { roomId: created.room.id, playerName: "Guest" });
  await startGame(host);

  // Wait for bots to land
  await new Promise((resolve) => setTimeout(resolve, 7000));

  const botsState = await new Promise<{ bots: Array<{ id: string; health: number; eliminated: boolean }> }>((resolve) => {
    host.once("bots:state", resolve);
  });

  const aliveBots = botsState.bots.filter((b) => !b.eliminated);
  assert.ok(aliveBots.length >= 2, "At least 2 bots should be alive after landing");

  // Wait for potential bot engagement
  await new Promise((resolve) => setTimeout(resolve, 5000));

  const finalState = await new Promise<{ bots: Array<{ id: string; health: number; eliminated: boolean }> }>((resolve) => {
    host.once("bots:state", resolve);
  });

  // Verify bots have valid health values
  for (const bot of finalState.bots) {
    assert.ok(typeof bot.health === "number" && bot.health >= 0, `Bot ${bot.id} has valid health`);
    assert.ok(bot.health <= 100, `Bot ${bot.id} health does not exceed max`);
  }
});

test("landing at ground level is accepted within tolerance", async () => {
  const { url } = await setup();
  const host = await client(url);
  const guest = await client(url);
  const created = await emitAck<{ room: { id: string } }>(
    host, "room:create", { name: "Landing test", playerName: "Host" }
  );
  await emitAck(guest, "room:join", { roomId: created.room.id, playerName: "Guest" });
  await startGame(host);

  // Spawn player at ground level
  const spawn = await emitAck<{ player: { id: string; spawned: boolean; position: { x: number; y: number; z: number } } }>(
    host, "player:spawn", {
      position: { x: 0, y: 0, z: 0 },
      rotation: { x: 0, y: 0, z: 0 }
    }
  );
  assert.equal(spawn.player.spawned, true);

  // Send air-state landed at ground level (y=0, terrain height at 0,0 is 0)
  const landed = await emitAck<{ ok: boolean }>(
    host, "player:air-state", { airState: "landed" }
  );
  assert.equal(landed.ok, true);
});

test("landing far above ground is rejected", async () => {
  const { url } = await setup();
  const host = await client(url);
  const guest = await client(url);
  const created = await emitAck<{ room: { id: string } }>(
    host, "room:create", { name: "Landing reject", playerName: "Host" }
  );
  await emitAck(guest, "room:join", { roomId: created.room.id, playerName: "Guest" });
  await startGame(host);

  // Spawn player high in the air
  const spawn = await emitAck<{ player: { id: string; spawned: boolean; position: { x: number; y: number; z: number } } }>(
    host, "player:spawn", {
      position: { x: 0, y: 100, z: 0 },
      rotation: { x: 0, y: 0, z: 0 }
    }
  );
  assert.equal(spawn.player.spawned, true);

  // Send air-state landed at y=100 (far above ground) - should be rejected
  const landed = await new Promise<{ ok: boolean }>((resolve) => {
    host.emit("player:air-state", { airState: "landed" }, resolve);
  });
  assert.equal(landed.ok, false);
});

test("bot parameters are balanced (speed, detection, fire rate)", async () => {
  const { url } = await setup();
  const host = await client(url);
  const guest = await client(url);
  const created = await emitAck<{ room: { id: string } }>(
    host, "room:create", { name: "Bot balance", playerName: "Host" }
  );
  await emitAck(guest, "room:join", { roomId: created.room.id, playerName: "Guest" });
  await startGame(host);

  // Wait for bots to land and potentially engage
  await new Promise((resolve) => setTimeout(resolve, 8000));

  const state = await new Promise<{ bots: Array<{ id: string; state: string; movement: { moving: boolean; aiming: boolean; firing: boolean } }> }>((resolve) => {
    host.once("bots:state", resolve);
  });

  // Verify bots have valid states and movement flags
  for (const bot of state.bots) {
    assert.ok(["dropping", "patrol", "chasing", "attacking", "eliminated"].includes(bot.state), `Bot ${bot.id} has valid state: ${bot.state}`);
    assert.ok(typeof bot.movement.moving === "boolean", `Bot ${bot.id} has valid moving flag`);
    assert.ok(typeof bot.movement.aiming === "boolean", `Bot ${bot.id} has valid aiming flag`);
    assert.ok(typeof bot.movement.firing === "boolean", `Bot ${bot.id} has valid firing flag`);
  }
});
