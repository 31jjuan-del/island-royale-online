import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { resolve } from "node:path";
import express, { type ErrorRequestHandler } from "express";
import cors from "cors";
import { createServer, type Server as HttpServer } from "node:http";
import { Server, type Socket } from "socket.io";
import type {
  PlayerSnapshot,
  RoomSnapshot,
  RoomStatus,
  BotSnapshot,
  ChestSnapshot,
  InventorySnapshot,
  LootSnapshot,
  AirState,
  Rotation3,
  Vector3,
  WeaponRule
} from "../shared/types.js";
import {
  createBotLandPositions,
  createChestSpawns,
  createAircraftRoute,
  createSeededRandom,
  createStormSnapshot,
  terrainHeight
} from "../shared/worldSync.js";

type Player = PlayerSnapshot & {
  socketId: string;
  reconnectToken: string;
  disconnectedAt?: number;
  lastMovementAt: number;
  spawned: boolean;
  recentActions: Set<string>;
  lastShotAt: Map<string, number>;
  inventory: InventorySnapshot;
  reloadEndsAt?: number;
};

type Bot = BotSnapshot & {
  launchDelayMs: number;
  flightDurationMs: number;
  patrolTarget: Vector3;
  nextPatrolAt: number;
  nextShotAt: number;
  targetBotId: string | null;
};

type Room = {
  id: string;
  name: string;
  inviteCode: string;
  isPrivate: boolean;
  status: RoomStatus;
  maxPlayers: number;
  minPlayersToStart: number;
  hostPlayerId: string;
  players: Map<string, Player>;
  bots: Bot[];
  chests: Map<string, ChestSnapshot>;
  loot: Map<string, LootSnapshot>;
  worldRandom: () => number;
  nextLootId: number;
  createdAt: string;
  worldSeed: number;
  aircraftRoute: ReturnType<typeof createAircraftRoute>;
  startedAt: number | null;
  lastWorldTickAt?: number;
  startTimer?: NodeJS.Timeout;
};

export type GameServerOptions = {
  allowedOrigin?: string;
  maxPlayers?: number;
  reconnectGraceMs?: number;
  initialHealth?: number;
  initialShield?: number;
  weaponRules?: Record<string, WeaponRule>;
  maxCoordinate?: number;
  maxMovementSpeed?: number;
  maxTurnRate?: number;
  startingCountdownMs?: number;
  minPlayersToStart?: number;
  worldTickMs?: number;
  stormStartDelayMs?: number;
  initialStormRadius?: number;
  aircraftDurationMs?: number;
  botLaunchDelayMs?: number;
  botFlightDurationMs?: number;
  now?: () => number;
};

type CreateRoomInput = {
  name?: unknown;
  isPrivate?: unknown;
  maxPlayers?: unknown;
  playerName?: unknown;
};

type JoinInput = {
  roomId?: unknown;
  inviteCode?: unknown;
  playerName?: unknown;
  reconnectToken?: unknown;
};

type Ack = (response: Record<string, unknown>) => void;

const codeAlphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
const namePattern = /^[\p{L}\p{N} _.-]{2,32}$/u;
const allowedActions = new Set(["shoot", "reload", "interact", "emote", "custom"]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function validName(value: unknown, fallback: string): string {
  const name = typeof value === "string" ? value.trim() : fallback;
  if (!namePattern.test(name)) throw new Error("Player and room names must be 2–32 valid characters");
  return name;
}

function validVector(value: unknown, maxCoordinate: number): value is Vector3 {
  if (!isRecord(value)) return false;
  return ["x", "y", "z"].every((key) => {
    const component = value[key];
    return typeof component === "number" && Number.isFinite(component) &&
      Math.abs(component) <= maxCoordinate;
  });
}

function validRotation(value: unknown): value is Rotation3 {
  if (!isRecord(value)) return false;
  return ["x", "y", "z"].every((key) => typeof value[key] === "number" && Number.isFinite(value[key]));
}

function safeEqual(left: string, right: string): boolean {
  const a = Buffer.from(left);
  const b = Buffer.from(right);
  return a.length === b.length && timingSafeEqual(a, b);
}

function publicPlayer(player: Player): PlayerSnapshot {
  const { id, name, connected, position, rotation, movement, health, shield, eliminated, spawned, airState, lastSequence } = player;
  return {
    id, name, connected, position: { ...position }, rotation: { ...rotation },
    movement: { ...movement }, health, shield, eliminated, spawned, airState,
    lastSequence, inventory: cloneInventory(player.inventory)
  };
}

function cloneInventory(inventory: InventorySnapshot): InventorySnapshot {
  return {
    weapons: Object.fromEntries(
      Object.entries(inventory.weapons).map(([id, weapon]) => [id, { ...weapon }])
    ),
    selectedWeaponId: inventory.selectedWeaponId,
    medkits: inventory.medkits,
    shieldCells: inventory.shieldCells
  };
}

function publicBot(bot: Bot): BotSnapshot {
  const { id, position, rotation, landPosition, health, maxHealth, eliminated, state,
    airState, visible, targetPlayerId, targetBotId, movement, eliminatedAt } = bot;
  return {
    id, position: { ...position }, rotation: { ...rotation }, landPosition: { ...landPosition },
    health, maxHealth, eliminated, state, airState, visible, targetPlayerId, targetBotId,
    movement: { ...movement }, eliminatedAt
  };
}

function snapshot(
  room: Room,
  serverNow: number,
  stormStartDelayMs: number,
  initialStormRadius: number
): RoomSnapshot {
  return {
    id: room.id,
    name: room.name,
    isPrivate: room.isPrivate,
    status: room.status,
    hostPlayerId: room.hostPlayerId,
    maxPlayers: room.maxPlayers,
    minPlayersToStart: room.minPlayersToStart,
    players: [...room.players.values()].map(publicPlayer),
    createdAt: room.createdAt,
    worldSeed: room.worldSeed,
    aircraftRoute: room.aircraftRoute,
    startedAt: room.startedAt,
    serverNow,
    storm: createStormSnapshot(
      room.startedAt,
      serverNow,
      room.aircraftRoute.durationMs,
      stormStartDelayMs,
      initialStormRadius
    ),
    bots: room.bots.map(publicBot),
    chests: [...room.chests.values()].map((chest) => ({
      ...chest, position: { ...chest.position }
    })),
    loot: [...room.loot.values()].map((item) => ({
      ...item, position: { ...item.position }
    }))
  };
}

export function createGameServer(options: GameServerOptions = {}) {
  const maxPlayers = options.maxPlayers ?? 16;
  const reconnectGraceMs = options.reconnectGraceMs ?? 30_000;
  const initialHealth = options.initialHealth ?? 100;
  const initialShield = options.initialShield ?? 0;
  const maxCoordinate = options.maxCoordinate ?? 10_000;
  const maxMovementSpeed = options.maxMovementSpeed ?? 100;
  const maxTurnRate = options.maxTurnRate ?? 40;
  const startingCountdownMs = options.startingCountdownMs ?? 2_000;
  const minPlayersToStart = options.minPlayersToStart ?? 2;
  const worldTickMs = options.worldTickMs ?? 250;
  const stormStartDelayMs = options.stormStartDelayMs ?? 20_000;
  const initialStormRadius = options.initialStormRadius ?? 235;
  const aircraftDurationMs = options.aircraftDurationMs ?? 10_000;
  const now = options.now ?? Date.now;
  const weaponRules = options.weaponRules ?? {
    RIFLE: { damage: 25, range: 90, cooldownMs: 110, headshotDamage: 60, magazineSize: 30, reserveAmmo: 90, reloadMs: 1_600 },
    PISTOLA: { damage: 34, range: 48, cooldownMs: 280, headshotDamage: 80, magazineSize: 12, reserveAmmo: 48, reloadMs: 1_100 }
  };
  const app = express();
  const httpServer: HttpServer = createServer(app);
  const io = new Server(httpServer, {
    cors: { origin: options.allowedOrigin ?? "*", methods: ["GET", "POST"] },
    maxHttpBufferSize: 64 * 1024
  });
  const rooms = new Map<string, Room>();
  const disconnectTimers = new Map<string, NodeJS.Timeout>();
  const worldTimer: NodeJS.Timeout | undefined = worldTickMs > 0
    ? setInterval(tickWorld, worldTickMs)
    : undefined;
  worldTimer?.unref();
  const appOrigin = options.allowedOrigin ?? "*";
  const projectRoot = process.cwd();

  function createInventory(): InventorySnapshot {
    const weapons = Object.fromEntries(Object.entries(weaponRules).map(([id, rule]) => [
      id,
      {
        magazine: rule.magazineSize ?? (id === "PISTOLA" ? 12 : 30),
        reserve: rule.reserveAmmo ?? (id === "PISTOLA" ? 48 : 90)
      }
    ]));
    const selectedWeaponId = Object.hasOwn(weapons, "RIFLE")
      ? "RIFLE"
      : Object.keys(weapons)[0] ?? "";
    return { weapons, selectedWeaponId, medkits: 0, shieldCells: 0 };
  }

  app.disable("x-powered-by");
  app.use(cors({ origin: appOrigin === "*" ? true : appOrigin }));
  app.use(express.json({ limit: "32kb" }));
  app.get(["/", "/Island_Royale_Animaciones_Pro.html"], (_request, response) => {
    response.sendFile(resolve(projectRoot, "Island_Royale_Animaciones_Pro.html"));
  });
  app.get("/three.min.js", (_request, response) => {
    response.sendFile(resolve(projectRoot, "three.min.js"));
  });
  app.use("/client", express.static(resolve(projectRoot, "client"), { dotfiles: "deny", index: false }));

  function makeInviteCode(): string {
    let code = "";
    do {
      code = Array.from(randomBytes(6), (byte) => codeAlphabet[byte % codeAlphabet.length]).join("");
    } while ([...rooms.values()].some((room) => room.inviteCode === code));
    return code;
  }

  function makeRoom(input: CreateRoomInput): Room {
    const roomName = validName(input.name, "Island Royale");
    if (input.isPrivate !== undefined && typeof input.isPrivate !== "boolean") {
      throw new Error("isPrivate must be a boolean");
    }
    const requestedMax = input.maxPlayers === undefined ? maxPlayers : input.maxPlayers;
    if (typeof requestedMax !== "number" || !Number.isSafeInteger(requestedMax) ||
      requestedMax < 2 || requestedMax > maxPlayers) {
      throw new Error(`maxPlayers must be an integer between 2 and ${maxPlayers}`);
    }
    const worldSeed = randomBytes(4).readUInt32BE(0) || 1;
    const aircraftRoute = createAircraftRoute(worldSeed, aircraftDurationMs);
    const worldRandom = createSeededRandom((worldSeed ^ 0x10ad_b07) >>> 0);
    const flightDurationMs = options.botFlightDurationMs ?? 6_500;
    const bots: Bot[] = createBotLandPositions(worldSeed).map((landPosition, index) => {
      const launchDelayMs = options.botLaunchDelayMs ?? 1_000 + worldRandom() * 6_000;
      return {
        id: `bot-${String(index + 1).padStart(2, "0")}`,
        position: { ...aircraftRoute.start },
        rotation: { x: 0, y: Math.atan2(
          aircraftRoute.end.x - aircraftRoute.start.x,
          aircraftRoute.end.z - aircraftRoute.start.z
        ), z: 0 },
        landPosition,
        health: 100,
        maxHealth: 100,
        eliminated: false,
        state: "dropping",
        airState: "plane",
        visible: false,
        targetPlayerId: null,
        targetBotId: null,
        movement: { moving: false, aiming: false, firing: false },
        eliminatedAt: null,
        launchDelayMs,
        flightDurationMs,
        patrolTarget: { ...landPosition },
        nextPatrolAt: 0,
        nextShotAt: 0
      };
    });
    const room: Room = {
      id: randomUUID(),
      name: roomName,
      inviteCode: makeInviteCode(),
      isPrivate: input.isPrivate === true,
      status: "waiting",
      maxPlayers: requestedMax,
      minPlayersToStart,
      hostPlayerId: "",
      players: new Map(),
      bots,
      chests: new Map(createChestSpawns(worldSeed).map((chest) => [chest.id, {
        ...chest, opened: false
      }])),
      loot: new Map(),
      worldRandom,
      nextLootId: 1,
      createdAt: new Date(now()).toISOString(),
      worldSeed,
      aircraftRoute,
      startedAt: null
    };
    rooms.set(room.id, room);
    return room;
  }

  function publicRoom(room: Room) {
    return {
      ...snapshot(room, now(), stormStartDelayMs, initialStormRadius),
      playerCount: [...room.players.values()].filter((player) => player.connected).length
    };
  }

  function getRoom(id: unknown): Room {
    if (typeof id !== "string") throw new Error("A valid roomId is required");
    const room = rooms.get(id);
    if (!room) throw new Error("Room not found");
    return room;
  }

  function findPlayer(socketId: string): { room: Room; player: Player } | undefined {
    for (const room of rooms.values()) {
      const player = [...room.players.values()].find((candidate) =>
        candidate.socketId === socketId && candidate.connected);
      if (player) return { room, player };
    }
    return undefined;
  }

  function ackError(ack: unknown, message: string, code = "BAD_REQUEST"): void {
    if (typeof ack === "function") {
      (ack as Ack)({ ok: false, error: { code, message } });
    }
  }

  function register(socket: Socket, event: string, handler: (payload: unknown) => unknown): void {
    socket.on(event, (payload: unknown, ack?: unknown) => {
      try {
        const result = handler(payload);
        if (typeof ack === "function") (ack as Ack)({ ok: true, ...(isRecord(result) ? result : {}) });
      } catch (error) {
        const message = error instanceof Error ? error.message : "Request failed";
        const code = message === "Room not found" ? "NOT_FOUND" :
          message.includes("full") ? "ROOM_FULL" :
          message.includes("private") || message.includes("invite") ? "FORBIDDEN" : "BAD_REQUEST";
        ackError(ack, message, code);
        socket.emit("server:error", { code, message });
      }
    });
  }

  function addPlayer(room: Room, socket: Socket, playerName: string) {
    const id = randomUUID();
    const player: Player = {
      id,
      name: playerName,
      connected: true,
      socketId: socket.id,
      reconnectToken: randomBytes(32).toString("base64url"),
      position: { x: 0, y: 0, z: 0 },
      rotation: { x: 0, y: 0, z: 0 },
      movement: {},
      health: initialHealth,
      shield: initialShield,
      eliminated: false,
      spawned: false,
      airState: null,
      lastSequence: -1,
      lastMovementAt: now(),
      recentActions: new Set(),
      lastShotAt: new Map(),
      inventory: createInventory()
    };
    room.players.set(id, player);
    if (!room.hostPlayerId) room.hostPlayerId = id;
    socket.join(`room:${room.id}`);
    return player;
  }

  function joinRoom(socket: Socket, input: JoinInput) {
    let room: Room;
    if (input.roomId !== undefined) room = getRoom(input.roomId);
    else if (typeof input.inviteCode === "string") {
      room = [...rooms.values()].find((candidate) => safeEqual(candidate.inviteCode, input.inviteCode as string))!;
      if (!room) throw new Error("Invalid invite code");
    } else {
      throw new Error("roomId or inviteCode is required");
    }
    const playerName = validName(input.playerName, "Player");
    const reconnecting = typeof input.reconnectToken === "string"
      ? [...room.players.values()].find((player) =>
        safeEqual(player.reconnectToken, input.reconnectToken as string))
      : undefined;

    // A valid reconnect token is a stronger credential than the invite code:
    // a player returning within the grace window may rejoin a private room
    // without re-supplying the invite code.
    if (reconnecting) {
      const timer = disconnectTimers.get(reconnecting.id);
      if (timer) clearTimeout(timer);
      disconnectTimers.delete(reconnecting.id);
      if (reconnecting.socketId !== socket.id) {
        const previousSocket = io.sockets.sockets.get(reconnecting.socketId);
        if (previousSocket) previousSocket.disconnect(true);
      }
      reconnecting.connected = true;
      reconnecting.socketId = socket.id;
      reconnecting.disconnectedAt = undefined;
      reconnecting.name = playerName;
      socket.join(`room:${room.id}`);
      io.to(`room:${room.id}`).emit("player:reconnected", publicPlayer(reconnecting));
      emitRoomState(room);
      return { room, player: reconnecting, reconnected: true };
    }

    if (room.isPrivate) {
      if (typeof input.inviteCode !== "string" || !safeEqual(room.inviteCode, input.inviteCode)) {
        throw new Error("An invite code is required to join a private room");
      }
    } else if (typeof input.inviteCode === "string" && !safeEqual(room.inviteCode, input.inviteCode)) {
      throw new Error("Invalid invite code");
    }
    if (findPlayer(socket.id)) throw new Error("This socket already belongs to a room");
    if (room.status === "finished") throw new Error("Game has finished");
    if (room.players.size >= room.maxPlayers) throw new Error("Room is full");
    const player = addPlayer(room, socket, playerName);
    io.to(`room:${room.id}`).emit("player:joined", publicPlayer(player));
    return { room, player, reconnected: false };
  }

  function emitRoomState(room: Room): void {
    io.to(`room:${room.id}`).emit("room:state", snapshot(room, now(), stormStartDelayMs, initialStormRadius));
  }

  function applyDamage(room: Room, target: Player, amount: number, source: string): void {
    if (target.eliminated || amount <= 0) return;
    const shieldDamage = Math.min(target.shield, amount);
    target.shield -= shieldDamage;
    target.health = Math.max(0, target.health - (amount - shieldDamage));
    io.to(`room:${room.id}`).emit("player:health", {
      playerId: target.id,
      health: target.health,
      shield: target.shield,
      source,
      eliminated: target.health === 0
    });
    if (target.health !== 0) return;
    target.eliminated = true;
    io.to(`room:${room.id}`).emit("player:eliminated", {
      playerId: target.id,
      eliminatedBy: null,
      source
    });
    finishIfResolved(room);
    emitRoomState(room);
  }

  function applyBotDamage(room: Room, target: Bot, amount: number, sourceBotId: string): void {
    if (target.eliminated || amount <= 0) return;
    target.health = Math.max(0, target.health - amount);
    io.to(`room:${room.id}`).emit("bot:health", {
      botId: target.id,
      health: target.health,
      sourceBotId,
      eliminated: target.health === 0
    });
    if (target.health !== 0) return;
    eliminateBot(room, target);
  }

  function finishIfResolved(room: Room): void {
    if (room.status !== "in_progress") return;
    const alivePlayers = [...room.players.values()].filter((player) => !player.eliminated);
    const botsRemain = room.bots.some((bot) => !bot.eliminated);
    if (alivePlayers.length === 0) finishRoom(room, "all_players_eliminated");
    else if (alivePlayers.length === 1 && !botsRemain) {
      finishRoom(room, "last_player_standing", alivePlayers[0]?.id);
    }
  }

  function tickWorld(): void {
    for (const room of rooms.values()) {
      if (room.status !== "in_progress" || room.startedAt === null) continue;
      const currentTime = now();
      const previousTime = room.lastWorldTickAt ?? currentTime;
      const elapsedSeconds = Math.max(0, Math.min(1, (currentTime - previousTime) / 1000));
      room.lastWorldTickAt = currentTime;
      const state = createStormSnapshot(
        room.startedAt,
        currentTime,
        room.aircraftRoute.durationMs,
        stormStartDelayMs,
        initialStormRadius
      );
      io.to(`room:${room.id}`).emit("storm:state", state);
      if (elapsedSeconds === 0) continue;
      if (state.elapsedMs > 0) {
        for (const player of room.players.values()) {
          if (room.status !== "in_progress") break;
          if (!player.connected || !player.spawned || player.eliminated) continue;
          if (Math.hypot(player.position.x - state.center.x, player.position.z - state.center.z) > state.radius) {
            applyDamage(room, player, 3 * elapsedSeconds, "storm");
          }
        }
      }
      if (room.status !== "in_progress") continue;
      processReloads(room, currentTime);
      tickBots(room, currentTime, elapsedSeconds);
      io.to(`room:${room.id}`).emit("bots:state", {
        serverNow: currentTime,
        bots: room.bots.map(publicBot)
      });
    }
  }

  function emitInventory(room: Room, player: Player): void {
    io.to(`room:${room.id}`).emit("inventory:state", {
      playerId: player.id,
      inventory: cloneInventory(player.inventory)
    });
  }

  function emitLootState(room: Room): void {
    io.to(`room:${room.id}`).emit("loot:state", {
      chests: [...room.chests.values()].map((chest) => ({ ...chest, position: { ...chest.position } })),
      loot: [...room.loot.values()].map((item) => ({ ...item, position: { ...item.position } }))
    });
  }

  function addLoot(room: Room, type: LootSnapshot["type"], amount: number, x: number, z: number): LootSnapshot {
    const item: LootSnapshot = {
      id: `loot-${room.nextLootId++}`,
      type,
      amount,
      position: { x, y: terrainHeight(x, z), z },
      spawnedAt: now()
    };
    room.loot.set(item.id, item);
    return item;
  }

  function dropBotLoot(room: Room, bot: Bot): void {
    if (room.worldRandom() >= 0.92) return;
    const roll = room.worldRandom();
    const type = roll < 0.55 ? "ammo" : roll < 0.76 ? "shield" : "med";
    const amount = type === "ammo" ? 24 : 1;
    addLoot(
      room,
      type,
      amount,
      bot.position.x + (room.worldRandom() - 0.5) * 1.8,
      bot.position.z + (room.worldRandom() - 0.5) * 1.8
    );
    emitLootState(room);
  }

  function eliminateBot(room: Room, bot: Bot, player?: Player): void {
    if (bot.eliminated) return;
    bot.eliminated = true;
    bot.health = 0;
    bot.state = "eliminated";
    bot.movement = { moving: false, aiming: false, firing: false };
    bot.targetPlayerId = null;
    bot.eliminatedAt = now();
    io.to(`room:${room.id}`).emit("bot:eliminated", {
      botId: bot.id,
      eliminatedBy: player?.id ?? null,
      eliminatedAt: bot.eliminatedAt
    });
    if (player) {
      player.shield = Math.min(100, player.shield + 25);
      io.to(`room:${room.id}`).emit("player:health", {
        playerId: player.id,
        health: player.health,
        shield: player.shield,
        source: "bot_reward",
        eliminated: false
      });
      emitInventory(room, player);
    }
    dropBotLoot(room, bot);
    finishIfResolved(room);
  }

  function processReloads(room: Room, currentTime: number): void {
    for (const player of room.players.values()) {
      if (!player.reloadEndsAt || player.reloadEndsAt > currentTime) continue;
      const weaponId = player.inventory.selectedWeaponId;
      const weapon = player.inventory.weapons[weaponId];
      if (!weapon) {
        player.reloadEndsAt = undefined;
        continue;
      }
      const rule = weaponRules[weaponId];
      const capacity = rule?.magazineSize ?? (weaponId === "PISTOLA" ? 12 : 30);
      const amount = Math.min(capacity - weapon.magazine, weapon.reserve);
      weapon.magazine += amount;
      weapon.reserve -= amount;
      player.reloadEndsAt = undefined;
      emitInventory(room, player);
      io.to(`room:${room.id}`).emit("inventory:reload_completed", { playerId: player.id, weaponId });
    }
  }

  function tickBots(room: Room, currentTime: number, elapsedSeconds: number): void {
    if (room.startedAt === null) return;
    const elapsedMs = Math.max(0, currentTime - room.startedAt);
    const players = [...room.players.values()].filter((player) =>
      player.connected && player.spawned && !player.eliminated && player.airState === "landed"
    );
    const aliveBots = room.bots.filter((bot) => !bot.eliminated && bot.airState === "landed");
    const storm = createStormSnapshot(
      room.startedAt, currentTime, room.aircraftRoute.durationMs,
      stormStartDelayMs, initialStormRadius
    );

    for (const bot of room.bots) {
      if (bot.eliminated) continue;
      if (elapsedMs < bot.launchDelayMs) {
        bot.airState = "plane";
        bot.state = "dropping";
        bot.visible = false;
        bot.movement = { moving: false, aiming: false, firing: false };
        continue;
      }

      const flightProgress = Math.min(1, (elapsedMs - bot.launchDelayMs) / bot.flightDurationMs);
      if (flightProgress < 1) {
        const routeProgress = Math.min(1, elapsedMs / room.aircraftRoute.durationMs);
        const route = room.aircraftRoute;
        const planeX = route.start.x + (route.end.x - route.start.x) * routeProgress;
        const planeY = route.start.y + (route.end.y - route.start.y) * routeProgress +
          Math.sin(elapsedMs / 1000 * 1.7) * 0.5;
        const planeZ = route.start.z + (route.end.z - route.start.z) * routeProgress;
        bot.position = {
          x: planeX + (bot.landPosition.x - planeX) * flightProgress,
          y: planeY + (bot.landPosition.y - planeY) * flightProgress,
          z: planeZ + (bot.landPosition.z - planeZ) * flightProgress
        };
        bot.airState = flightProgress < 0.62 ? "dive" : "chute";
        bot.state = "dropping";
        bot.visible = true;
        bot.movement = { moving: true, aiming: false, firing: false };
        bot.rotation.y = Math.atan2(
          bot.landPosition.x - bot.position.x,
          bot.landPosition.z - bot.position.z
        );
        continue;
      }

      if (bot.airState !== "landed") {
        bot.position = { ...bot.landPosition };
        bot.airState = "landed";
        bot.state = "patrol";
        bot.visible = true;
      }

      const outsideStorm = Math.hypot(
        bot.position.x - storm.center.x,
        bot.position.z - storm.center.z
      ) > storm.radius;
      if (outsideStorm) {
        bot.health = Math.max(0, bot.health - 2 * elapsedSeconds);
        if (bot.health === 0) {
          eliminateBot(room, bot);
          continue;
        }
      }

      // Build candidate targets: players first, then other alive bots
      let target: Player | undefined;
      let targetBot: Bot | undefined;
      let targetDistance = 50;
      for (const player of players) {
        const distance = Math.hypot(
          player.position.x - bot.position.x,
          player.position.z - bot.position.z
        );
        if (distance < targetDistance) {
          target = player;
          targetBot = undefined;
          targetDistance = distance;
        }
      }
      for (const other of aliveBots) {
        if (other.id === bot.id) continue;
        const distance = Math.hypot(
          other.position.x - bot.position.x,
          other.position.z - bot.position.z
        );
        if (distance < targetDistance) {
          target = undefined;
          targetBot = other;
          targetDistance = distance;
        }
      }

      // Line-of-sight check: skip targets blocked by terrain/obstacles
      let hasLOS = true;
      const targetEntity = target || targetBot;
      if (targetEntity) {
        const tx = targetEntity.position.x;
        const tz = targetEntity.position.z;
        const bx = bot.position.x;
        const bz = bot.position.z;
        const steps = Math.max(2, Math.ceil(targetDistance / 5));
        for (let i = 1; i <= steps; i++) {
          const t = i / steps;
          const sx = bx + (tx - bx) * t;
          const sz = bz + (tz - bz) * t;
          if (Math.hypot(sx - tx, sz - tz) < 3) break;
          const ground = terrainHeight(sx, sz);
          const botHeight = bot.position.y;
          if (ground > botHeight + 1.2) {
            hasLOS = false;
            break;
          }
        }
      }

      let destination: Vector3;
      let speed = 2.5;
      let nowTargetPlayerId: string | null = null;
      let nowTargetBotId: string | null = null;

      if (outsideStorm) {
        destination = { x: storm.center.x, y: 0, z: storm.center.z };
        speed = 3.5;
        bot.state = "chasing";
      } else if (target && hasLOS && targetDistance < 50) {
        destination = target.position;
        nowTargetPlayerId = target.id;
        bot.state = targetDistance < 14 ? "attacking" : "chasing";
        speed = targetDistance < 14 ? 0 : 3.5;
      } else if (targetBot && hasLOS && targetDistance < 50) {
        destination = targetBot.position;
        nowTargetBotId = targetBot.id;
        bot.state = targetDistance < 14 ? "attacking" : "chasing";
        speed = targetDistance < 14 ? 0 : 3.5;
      } else {
        bot.state = "patrol";
        if (currentTime >= bot.nextPatrolAt ||
          Math.hypot(bot.patrolTarget.x - bot.position.x, bot.patrolTarget.z - bot.position.z) < 3) {
          const angle = room.worldRandom() * Math.PI * 2;
          const radius = room.worldRandom() * storm.radius * 0.8;
          bot.patrolTarget = {
            x: storm.center.x + Math.cos(angle) * radius,
            y: 0,
            z: storm.center.z + Math.sin(angle) * radius
          };
          bot.nextPatrolAt = currentTime + (4 + room.worldRandom() * 5) * 1000;
        }
        destination = bot.patrolTarget;
      }

      bot.targetPlayerId = nowTargetPlayerId;
      bot.targetBotId = nowTargetBotId;

      const dx = destination.x - bot.position.x;
      const dz = destination.z - bot.position.z;
      const distance = Math.hypot(dx, dz);
      const moving = distance > 1 && speed > 0;
      if (moving) {
        const step = Math.min(distance, speed * elapsedSeconds);
        bot.position.x += dx / distance * step;
        bot.position.z += dz / distance * step;
        bot.rotation.y = Math.atan2(dx, dz);
      } else if (targetEntity) {
        bot.rotation.y = Math.atan2(
          targetEntity.position.x - bot.position.x,
          targetEntity.position.z - bot.position.z
        );
      }
      const ground = Math.max(terrainHeight(bot.position.x, bot.position.z), -0.9);
      bot.position.y += (ground - bot.position.y) * Math.min(1, elapsedSeconds * 12);
      const aiming = Boolean(hasLOS && targetEntity && targetDistance < 60);
      bot.movement = {
        moving,
        aiming,
        firing: false
      };

      const targetEntityForShot = targetEntity;
      if (targetEntityForShot && hasLOS && targetDistance < 60 && currentTime >= bot.nextShotAt) {
        bot.nextShotAt = currentTime + (800 + room.worldRandom() * 700);
        const hitChance = Math.max(0.05, 0.45 - targetDistance / 120);
        if (room.worldRandom() < hitChance) {
          bot.movement.firing = true;
          if (target) {
            applyDamage(room, target, 8, "bot");
            io.to(`room:${room.id}`).emit("bot:shot", {
              botId: bot.id,
              targetPlayerId: target.id,
              position: { ...bot.position },
              serverNow: currentTime
            });
          } else if (targetBot) {
            applyBotDamage(room, targetBot, 8, bot.id);
            io.to(`room:${room.id}`).emit("bot:shot", {
              botId: bot.id,
              targetBotId: targetBot.id,
              position: { ...bot.position },
              serverNow: currentTime
            });
          }
        }
      }
    }
  }

  app.get("/api/health", (_request, response) => {
    response.json({ status: "ok", service: "island-royale-online", rooms: rooms.size });
  });

  app.get("/api/rooms", (request, response) => {
    const requestedLimit = Number(request.query.limit ?? 50);
    const limit = Number.isSafeInteger(requestedLimit) ? Math.min(Math.max(requestedLimit, 1), 100) : 50;
    const listed = [...rooms.values()]
      .filter((room) => !room.isPrivate && room.status !== "finished" &&
        [...room.players.values()].filter((player) => player.connected).length < room.maxPlayers)
      .slice(0, limit)
      .map(publicRoom);
    response.json({ rooms: listed });
  });

  app.post("/api/rooms", (request, response, next) => {
    try {
      if (!isRecord(request.body)) return response.status(400).json({ error: "Request body must be an object" });
      const room = makeRoom(request.body);
      response.status(201).json({
        ...publicRoom(room),
        inviteCode: room.inviteCode
      });
    } catch (error) {
      next(error);
    }
  });

  app.get("/api/rooms/:roomId", (request, response) => {
    const room = rooms.get(request.params.roomId);
    if (!room || room.isPrivate) return response.status(404).json({ error: "Room not found" });
    response.json(publicRoom(room));
  });

  app.post("/api/rooms/:roomId/join", (request, response, next) => {
    try {
      const room = getRoom(request.params.roomId);
      if (room.isPrivate) return response.status(403).json({ error: "Private rooms require a socket invite" });
      if (room.status === "finished" || room.players.size >= room.maxPlayers) {
        return response.status(409).json({ error: "Room is not joinable" });
      }
      response.json({ roomId: room.id, joinVia: "Socket.IO room:join" });
    } catch (error) {
      next(error);
    }
  });

  app.get("/api/openapi.json", (_request, response) => {
    response.json({
      openapi: "3.1.0",
      info: { title: "Island Royale Online API", version: "1.0.0" },
      servers: [{ url: "/" }],
      paths: {
        "/api/health": { get: { summary: "Health check", responses: { "200": { description: "Service status" } } } },
        "/api/rooms": {
          get: { summary: "List joinable public rooms", responses: { "200": { description: "Public rooms" } } },
          post: {
            summary: "Create a public or private lobby",
            requestBody: { required: true, content: { "application/json": { schema: { type: "object" } } } },
            responses: { "201": { description: "Created lobby and invite code" } }
          }
        },
        "/api/rooms/{roomId}": {
          get: { summary: "Get a public room", parameters: [{ name: "roomId", in: "path", required: true, schema: { type: "string" } }], responses: { "200": { description: "Room" }, "404": { description: "Not found" } } }
        },
        "/api/rooms/{roomId}/join": {
          post: { summary: "Check public room joinability; complete join over Socket.IO", responses: { "200": { description: "Use room:join over Socket.IO" } } }
        }
      },
      "x-socket-events": {
        client: [
          "room:create", "room:find", "room:join", "room:start", "room:finish",
          "player:spawn", "player:move", "player:air-state", "player:action",
          "combat:fire", "loot:open", "loot:pickup", "inventory:select-weapon",
          "inventory:reload", "inventory:use"
        ],
        server: [
          "room:created", "room:joined", "room:state", "player:joined", "player:updated",
          "player:air-state", "player:health", "storm:state", "player:action", "combat:hit",
          "player:eliminated", "bots:state", "bot:eliminated", "bot:shot", "loot:state",
          "loot:opened", "inventory:state", "inventory:reload_started",
          "inventory:reload_completed", "game:started", "game:finished", "server:error"
        ]
      }
    });
  });

  const errorHandler: ErrorRequestHandler = (error, _request, response, _next) => {
    if (response.headersSent) return;
    const status = error instanceof SyntaxError ? 400 : 400;
    response.status(status).json({ error: error instanceof Error ? error.message : "Request failed" });
  };
  app.use(errorHandler);

  io.on("connection", (socket) => {
    register(socket, "room:create", (raw) => {
      if (!isRecord(raw)) throw new Error("Request body must be an object");
      if (findPlayer(socket.id)) throw new Error("This socket already belongs to a room");
      const room = makeRoom(raw);
      const player = addPlayer(room, socket, validName(raw.playerName, "Host"));
      const response = {
        room: snapshot(room, now(), stormStartDelayMs, initialStormRadius),
        playerId: player.id,
        reconnectToken: player.reconnectToken,
        inviteCode: room.inviteCode
      };
      socket.emit("room:created", response);
      emitRoomState(room);
      return response;
    });

    register(socket, "room:find", () => {
      const room = [...rooms.values()].find((candidate) => !candidate.isPrivate &&
        candidate.status !== "finished" && candidate.players.size < candidate.maxPlayers);
      return room ? { room: publicRoom(room) } : { room: null };
    });

    register(socket, "room:join", (raw) => {
      if (!isRecord(raw)) throw new Error("Request body must be an object");
      const joined = joinRoom(socket, raw as JoinInput);
      const response = {
        room: snapshot(joined.room, now(), stormStartDelayMs, initialStormRadius),
        playerId: joined.player.id,
        reconnectToken: joined.player.reconnectToken,
        inviteCode: joined.room.inviteCode,
        reconnected: joined.reconnected
      };
      socket.emit("room:joined", response);
      emitRoomState(joined.room);
      return response;
    });

    register(socket, "player:spawn", (raw) => {
      const joined = findPlayer(socket.id);
      if (!joined) throw new Error("Join a room before spawning");
      if (joined.room.status !== "starting" && joined.room.status !== "in_progress") {
        throw new Error("Spawning is only accepted after the game starts");
      }
      if (joined.player.eliminated) throw new Error("Eliminated players cannot spawn");
      if (joined.player.spawned) return { spawned: true, duplicate: true, player: publicPlayer(joined.player) };
      if (!isRecord(raw) || !validVector(raw.position, 250) || !validRotation(raw.rotation) ||
        raw.position.y < 80 || raw.position.y > 160 ||
        Math.hypot(raw.position.x, raw.position.z) > 230) {
        throw new Error("Spawn position must be within the configured aircraft corridor");
      }
      joined.player.position = { ...raw.position };
      joined.player.rotation = { ...raw.rotation };
      joined.player.movement = {};
      joined.player.spawned = true;
      joined.player.airState = "plane";
      joined.player.lastSequence = -1;
      joined.player.lastMovementAt = now();
      io.to(`room:${joined.room.id}`).emit("player:spawned", publicPlayer(joined.player));
      emitRoomState(joined.room);
      return { spawned: true, player: publicPlayer(joined.player) };
    });

    register(socket, "player:air-state", (raw) => {
      const joined = findPlayer(socket.id);
      if (!joined) throw new Error("Join a room before changing air state");
      if (joined.room.status !== "in_progress" || joined.player.eliminated || !joined.player.spawned) {
        throw new Error("Player cannot change air state in the current room state");
      }
      if (!isRecord(raw) || !["dive", "chute", "landed"].includes(String(raw.airState))) {
        throw new Error("Air state must be dive, chute, or landed");
      }
      const nextState = raw.airState as AirState;
      const allowedTransition = (joined.player.airState === "plane" && nextState === "dive") ||
        (joined.player.airState === "dive" && (nextState === "chute" || nextState === "landed")) ||
        (joined.player.airState === "chute" && nextState === "landed");
      if (joined.player.airState === nextState) return { airState: nextState, duplicate: true };
      if (!allowedTransition) throw new Error("Air-state transition is not allowed");
      if (nextState === "landed") {
        const ground = Math.max(0, terrainHeight(joined.player.position.x, joined.player.position.z));
        if (Math.abs(joined.player.position.y - ground) > 10) {
          throw new Error("Landing is only accepted at the shared terrain surface");
        }
      }
      joined.player.airState = nextState;
      const event = { playerId: joined.player.id, airState: nextState, serverNow: now() };
      io.to(`room:${joined.room.id}`).emit("player:air-state", event);
      return { airState: nextState };
    });

    register(socket, "room:start", (raw) => {
      const joined = findPlayer(socket.id);
      if (!joined) throw new Error("Join a room before starting a game");
      if (joined.room.hostPlayerId !== joined.player.id) throw new Error("Only the host can start the game");
      if (joined.room.status !== "waiting") throw new Error("Game is not waiting to start");
      const activePlayers = [...joined.room.players.values()].filter((player) => player.connected && !player.eliminated).length;
      if (activePlayers < minPlayersToStart) throw new Error(`At least ${minPlayersToStart} connected players are required`);
      joined.room.status = "starting";
      io.to(`room:${joined.room.id}`).emit("room:state", snapshot(
        joined.room, now(), stormStartDelayMs, initialStormRadius
      ));
      io.to(`room:${joined.room.id}`).emit("game:starting", {
        roomId: joined.room.id,
        startsAt: now() + startingCountdownMs
      });
      joined.room.startTimer = setTimeout(() => {
        if (joined.room.status !== "starting") return;
        const remaining = [...joined.room.players.values()].filter((player) => player.connected && !player.eliminated).length;
        if (remaining < minPlayersToStart) {
          joined.room.status = "waiting";
          joined.room.startTimer = undefined;
          io.to(`room:${joined.room.id}`).emit("game:start_cancelled", { roomId: joined.room.id });
          emitRoomState(joined.room);
          return;
        }
        joined.room.status = "in_progress";
        joined.room.startedAt = now();
        joined.room.lastWorldTickAt = joined.room.startedAt;
        joined.room.startTimer = undefined;
        io.to(`room:${joined.room.id}`).emit("game:started", snapshot(
          joined.room, now(), stormStartDelayMs, initialStormRadius
        ));
        emitRoomState(joined.room);
      }, startingCountdownMs);
      joined.room.startTimer.unref();
      return { status: joined.room.status, startsAt: now() + startingCountdownMs };
    });

    register(socket, "room:finish", (raw) => {
      const joined = findPlayer(socket.id);
      if (!joined) throw new Error("Join a room before ending a game");
      if (joined.room.hostPlayerId !== joined.player.id) throw new Error("Only the host can finish the game");
      if (!isRecord(raw) || (raw.reason !== undefined && typeof raw.reason !== "string")) {
        throw new Error("A valid finish payload is required");
      }
      finishRoom(joined.room, typeof raw.reason === "string" ? raw.reason : "host");
      return { status: joined.room.status };
    });

    register(socket, "player:move", (raw) => {
      const joined = findPlayer(socket.id);
      if (!joined) throw new Error("Join a room before sending movement");
      if (!isRecord(raw) || !validVector(raw.position, maxCoordinate) || !validRotation(raw.rotation) ||
        !Number.isSafeInteger(raw.sequence) || (raw.sequence as number) < 0) {
        throw new Error("Movement requires finite position/rotation values and a non-negative integer sequence");
      }
      if (joined.room.status !== "starting" && joined.room.status !== "in_progress") {
        throw new Error("Movement is only accepted while the game is starting or in progress");
      }
      if (joined.player.eliminated) throw new Error("Eliminated players cannot move");
      if (typeof raw.sequence === "number" && raw.sequence <= joined.player.lastSequence) {
        return { ignored: true, reason: "stale_sequence" };
      }
      if (!joined.player.spawned) throw new Error("Player must complete the server-authorized spawn first");
      const elapsedSeconds = Math.max(0.05, Math.min(1, (now() - joined.player.lastMovementAt) / 1000));
      const yawDelta = Math.atan2(
        Math.sin(raw.rotation.y - joined.player.rotation.y),
        Math.cos(raw.rotation.y - joined.player.rotation.y)
      );
      const pitchDelta = raw.rotation.x - joined.player.rotation.x;
      if (Math.hypot(yawDelta, pitchDelta) > maxTurnRate * elapsedSeconds + 0.15) {
        throw new Error("Rotation exceeds the configured turn-rate limit");
      }
      const dx = raw.position.x - joined.player.position.x;
      const dy = raw.position.y - joined.player.position.y;
      const dz = raw.position.z - joined.player.position.z;
      const horizontalDist = Math.hypot(dx, dz);
      const verticalDist = Math.abs(dy);
      const airState = typeof raw.airState === "string" ? raw.airState : undefined;
      const isAirborne = airState === "dive" || airState === "chute";
      const ground = Math.max(0, terrainHeight(raw.position.x, raw.position.z));
      if (isAirborne) {
        const maxAirHorizontal = airState === "chute" ? 14 : 24;
        if (horizontalDist > maxAirHorizontal * elapsedSeconds + 1) {
          throw new Error("Air movement exceeds the configured speed limit");
        }
        if (verticalDist > 40 * elapsedSeconds + 2) {
          throw new Error("Vertical speed exceeds the configured air limit");
        }
        if (raw.position.y < ground - 5 || raw.position.y > 200) {
          throw new Error("Air position outside valid bounds");
        }
      } else {
        if (Math.hypot(dx, dy, dz) > maxMovementSpeed * elapsedSeconds + 1) {
          throw new Error("Movement exceeds the configured speed limit");
        }
        if (airState === "landed" && Math.abs(raw.position.y - ground) > 10) {
          throw new Error("Landing is only accepted at the shared terrain surface");
        }
      }
      if (raw.movement !== undefined && (!isRecord(raw.movement) ||
        Object.values(raw.movement).some((value) => typeof value !== "boolean"))) {
        throw new Error("Movement flags must be boolean values");
      }
      joined.player.position = { ...raw.position };
      joined.player.rotation = { ...raw.rotation };
      joined.player.movement = raw.movement as Record<string, boolean> | undefined ?? {};
      if (airState === "dive" || airState === "chute" || airState === "landed" || airState === "plane") {
        joined.player.airState = airState;
      }
      joined.player.lastSequence = raw.sequence as number;
      joined.player.lastMovementAt = now();
      const update = {
        id: joined.player.id,
        position: joined.player.position,
        rotation: joined.player.rotation,
        movement: joined.player.movement,
        sequence: joined.player.lastSequence,
        airState: joined.player.airState
      };
      socket.to(`room:${joined.room.id}`).emit("player:updated", update);
      return { sequence: joined.player.lastSequence };
    });

    register(socket, "loot:open", (raw) => {
      const joined = findPlayer(socket.id);
      if (!joined) throw new Error("Join a room before opening loot");
      if (joined.room.status !== "in_progress" || joined.player.eliminated ||
        joined.player.airState !== "landed") {
        throw new Error("Loot can only be opened by a living landed player");
      }
      if (!isRecord(raw) || typeof raw.chestId !== "string") {
        throw new Error("A chestId is required");
      }
      const chest = joined.room.chests.get(raw.chestId);
      if (!chest || chest.opened) throw new Error("Chest is not available");
      const distance = Math.hypot(
        chest.position.x - joined.player.position.x,
        chest.position.z - joined.player.position.z
      );
      if (distance > 4.2) throw new Error("Chest is out of reach");
      chest.opened = true;
      const drops: LootSnapshot[] = [];
      const types: LootSnapshot["type"][] = ["ammo", "ammo", "med", "shield"];
      for (let index = 0; index < 3; index += 1) {
        const type = types[Math.floor(joined.room.worldRandom() * types.length)]!;
        const angle = joined.room.worldRandom() * Math.PI * 2;
        const radius = 0.7 + joined.room.worldRandom() * 0.7;
        drops.push(addLoot(
          joined.room, type, type === "ammo" ? 30 : 1,
          chest.position.x + Math.cos(angle) * radius,
          chest.position.z + Math.sin(angle) * radius
        ));
      }
      io.to(`room:${joined.room.id}`).emit("loot:opened", {
        chestId: chest.id,
        drops,
        playerId: joined.player.id
      });
      emitLootState(joined.room);
      return { chestId: chest.id, drops };
    });

    register(socket, "loot:pickup", (raw) => {
      const joined = findPlayer(socket.id);
      if (!joined) throw new Error("Join a room before picking up loot");
      if (joined.room.status !== "in_progress" || joined.player.eliminated ||
        joined.player.airState !== "landed") {
        throw new Error("Loot can only be picked up by a living landed player");
      }
      if (!isRecord(raw) || typeof raw.lootId !== "string") {
        throw new Error("A lootId is required");
      }
      const item = joined.room.loot.get(raw.lootId);
      if (!item) throw new Error("Loot is no longer available");
      const distance = Math.hypot(
        item.position.x - joined.player.position.x,
        item.position.z - joined.player.position.z
      );
      if (distance > 1.8) throw new Error("Loot is out of reach");
      const inventory = joined.player.inventory;
      if (item.type === "ammo") {
        const rifle = inventory.weapons.RIFLE;
        const pistol = inventory.weapons.PISTOLA;
        if (!rifle && !pistol) throw new Error("No compatible weapon can use this ammunition");
        if (rifle) rifle.reserve += item.amount;
        if (pistol) pistol.reserve += Math.ceil(item.amount * 0.55);
      } else if (item.type === "med") {
        if (inventory.medkits >= 5) throw new Error("Medkit inventory is full");
        inventory.medkits += 1;
      } else {
        if (inventory.shieldCells >= 5) throw new Error("Shield inventory is full");
        inventory.shieldCells += 1;
      }
      joined.room.loot.delete(item.id);
      emitInventory(joined.room, joined.player);
      emitLootState(joined.room);
      return { lootId: item.id, inventory: cloneInventory(inventory) };
    });

    register(socket, "inventory:select-weapon", (raw) => {
      const joined = findPlayer(socket.id);
      if (!joined) throw new Error("Join a room before selecting a weapon");
      if (joined.room.status !== "in_progress" || joined.player.eliminated ||
        joined.player.airState !== "landed") {
        throw new Error("Weapons can only be selected by a living landed player");
      }
      if (!isRecord(raw) || typeof raw.weaponId !== "string" ||
        !joined.player.inventory.weapons[raw.weaponId]) {
        throw new Error("Weapon is not in the inventory");
      }
      if (joined.player.reloadEndsAt) throw new Error("Cannot switch weapons while reloading");
      joined.player.inventory.selectedWeaponId = raw.weaponId;
      emitInventory(joined.room, joined.player);
      return { inventory: cloneInventory(joined.player.inventory) };
    });

    register(socket, "inventory:reload", (raw) => {
      const joined = findPlayer(socket.id);
      if (!joined) throw new Error("Join a room before reloading");
      if (joined.room.status !== "in_progress" || joined.player.eliminated ||
        joined.player.airState !== "landed") {
        throw new Error("Only a living landed player can reload");
      }
      if (!isRecord(raw) || typeof raw.weaponId !== "string" ||
        raw.weaponId !== joined.player.inventory.selectedWeaponId) {
        throw new Error("Reload must match the selected weapon");
      }
      if (joined.player.reloadEndsAt) throw new Error("Weapon is already reloading");
      const weapon = joined.player.inventory.weapons[raw.weaponId];
      const rule = weaponRules[raw.weaponId];
      if (!weapon || !rule) throw new Error("Weapon is not in the inventory");
      const capacity = rule.magazineSize ?? (raw.weaponId === "PISTOLA" ? 12 : 30);
      if (weapon.magazine >= capacity || weapon.reserve <= 0) {
        throw new Error("Weapon does not need or cannot be reloaded");
      }
      const reloadMs = rule.reloadMs ?? 1_600;
      joined.player.reloadEndsAt = now() + reloadMs;
      io.to(`room:${joined.room.id}`).emit("inventory:reload_started", {
        playerId: joined.player.id,
        weaponId: raw.weaponId,
        endsAt: joined.player.reloadEndsAt
      });
      return { reloadEndsAt: joined.player.reloadEndsAt };
    });

    register(socket, "inventory:use", (raw) => {
      const joined = findPlayer(socket.id);
      if (!joined) throw new Error("Join a room before using an item");
      if (joined.room.status !== "in_progress" || joined.player.eliminated ||
        joined.player.airState !== "landed") {
        throw new Error("Items can only be used by a living landed player");
      }
      if (!isRecord(raw) || (raw.item !== "med" && raw.item !== "shield")) {
        throw new Error("Item must be med or shield");
      }
      if (raw.item === "med") {
        if (joined.player.inventory.medkits < 1 || joined.player.health >= 100) {
          throw new Error("No usable medkit is available");
        }
        joined.player.inventory.medkits -= 1;
        joined.player.health = Math.min(100, joined.player.health + 45);
      } else {
        if (joined.player.inventory.shieldCells < 1 || joined.player.shield >= 100) {
          throw new Error("No usable shield cell is available");
        }
        joined.player.inventory.shieldCells -= 1;
        joined.player.shield = Math.min(100, joined.player.shield + 40);
      }
      io.to(`room:${joined.room.id}`).emit("player:health", {
        playerId: joined.player.id,
        health: joined.player.health,
        shield: joined.player.shield,
        source: "inventory",
        eliminated: false
      });
      emitInventory(joined.room, joined.player);
      return {
        health: joined.player.health,
        shield: joined.player.shield,
        inventory: cloneInventory(joined.player.inventory)
      };
    });

    register(socket, "player:action", (raw) => {
      const joined = findPlayer(socket.id);
      if (!joined) throw new Error("Join a room before sending actions");
      if (joined.room.status !== "in_progress") throw new Error("Actions are only accepted during a game");
      if (joined.player.eliminated || !joined.player.spawned) throw new Error("Player cannot act in the current state");
      if (!isRecord(raw) || typeof raw.actionId !== "string" || raw.actionId.length < 1 ||
        raw.actionId.length > 128 || typeof raw.action !== "string" ||
        !allowedActions.has(raw.action) || (raw.payload !== undefined &&
        (!isRecord(raw.payload) || Buffer.byteLength(JSON.stringify(raw.payload)) > 4096))) {
        throw new Error("Action payload is invalid");
      }
      if (joined.player.recentActions.has(raw.actionId)) return { duplicate: true };
      trackAction(joined.player, raw.actionId);
      const action = {
        playerId: joined.player.id,
        actionId: raw.actionId,
        action: raw.action,
        payload: raw.payload ?? {}
      };
      io.to(`room:${joined.room.id}`).emit("player:action", action);
      return { duplicate: false };
    });

    register(socket, "combat:fire", (raw) => {
      const joined = findPlayer(socket.id);
      if (!joined) throw new Error("Join a room before firing");
      if (joined.room.status !== "in_progress") throw new Error("Combat is only accepted during a game");
      if (joined.player.eliminated || !joined.player.spawned) throw new Error("Eliminated or unspawned players cannot fire");
      if (joined.player.airState !== "landed") throw new Error("Players can only fire after server-authorized landing");
      if (!isRecord(raw) || typeof raw.actionId !== "string" || raw.actionId.length < 1 ||
        raw.actionId.length > 128 || typeof raw.weaponId !== "string" ||
        !validVector(raw.origin, maxCoordinate) || !validVector(raw.direction, 1)) {
        throw new Error("Fire action requires a valid actionId, weaponId, origin and direction");
      }
      if (joined.player.recentActions.has(raw.actionId)) return { duplicate: true };
      const rule = weaponRules[raw.weaponId];
      if (!rule) throw new Error("Weapon has no server-configured rule");
      if (joined.player.inventory.selectedWeaponId !== raw.weaponId) {
        throw new Error("Fired weapon is not selected");
      }
      const lastShotAt = joined.player.lastShotAt.get(raw.weaponId) ?? 0;
      if (joined.player.lastShotAt.has(raw.weaponId) && now() - lastShotAt < rule.cooldownMs) {
        throw new Error("Weapon is on cooldown");
      }
      const weapon = joined.player.inventory.weapons[raw.weaponId];
      if (!weapon || weapon.magazine <= 0) throw new Error("Weapon magazine is empty");
      if (joined.player.reloadEndsAt) throw new Error("Cannot fire while reloading");
      {
        if (Math.hypot(raw.origin.x - joined.player.position.x, raw.origin.y - joined.player.position.y,
          raw.origin.z - joined.player.position.z) > 8) throw new Error("Fire origin is too far from the server player position");
        const directionLength = Math.hypot(raw.direction.x, raw.direction.y, raw.direction.z);
        if (directionLength < 0.999 || directionLength > 1.001) {
          throw new Error("Fire direction must be normalized");
        }
        const expectedDirection = {
          x: -Math.sin(joined.player.rotation.y) * Math.cos(joined.player.rotation.x),
          y: Math.sin(joined.player.rotation.x),
          z: -Math.cos(joined.player.rotation.y) * Math.cos(joined.player.rotation.x)
        };
        const facingDot = raw.direction.x * expectedDirection.x +
          raw.direction.y * expectedDirection.y + raw.direction.z * expectedDirection.z;
        if (facingDot < 0.75) throw new Error("Fire direction does not match the server-known player orientation");
      }

      trackAction(joined.player, raw.actionId);
      joined.player.lastShotAt.set(raw.weaponId, now());
      weapon.magazine -= 1;
      emitInventory(joined.room, joined.player);

      const direction = raw.direction as Vector3;
      const origin = raw.origin as Vector3;
      let closestDistance = rule.range;
      let botTarget: Bot | undefined;
      let playerTarget: Player | undefined;
      let headshot = false;
      const intersectSphere = (center: Vector3, radius: number): number | undefined => {
        const ox = origin.x - center.x;
        const oy = origin.y - center.y;
        const oz = origin.z - center.z;
        const projection = -(ox * direction.x + oy * direction.y + oz * direction.z);
        if (projection <= 0 || projection > closestDistance) return undefined;
        const perpendicularSquared = ox * ox + oy * oy + oz * oz - projection * projection;
        if (perpendicularSquared > radius * radius) return undefined;
        return projection - Math.sqrt(radius * radius - perpendicularSquared);
      };

      for (const bot of joined.room.bots) {
        if (bot.eliminated || bot.airState !== "landed") continue;
        const bodyDistance = intersectSphere({
          x: bot.position.x, y: bot.position.y + 1.05, z: bot.position.z
        }, 0.75);
        const headDistance = intersectSphere({
          x: bot.position.x, y: bot.position.y + 1.85, z: bot.position.z
        }, 0.34);
        const distance = Math.min(bodyDistance ?? Infinity, headDistance ?? Infinity);
        if (distance < closestDistance) {
          closestDistance = distance;
          botTarget = bot;
          playerTarget = undefined;
          headshot = headDistance !== undefined && headDistance <= distance;
        }
      }
      for (const target of joined.room.players.values()) {
        if (target.id === joined.player.id || !target.connected || target.eliminated ||
          !target.spawned || target.airState !== "landed") continue;
        const distance = intersectSphere({
          x: target.position.x, y: target.position.y + 1.2, z: target.position.z
        }, 0.72);
        if (distance !== undefined && distance < closestDistance) {
          closestDistance = distance;
          playerTarget = target;
          botTarget = undefined;
          headshot = false;
        }
      }

      if (botTarget) {
        const damage = headshot ? rule.headshotDamage ?? rule.damage : rule.damage;
        botTarget.health = Math.max(0, botTarget.health - damage);
        const eliminated = botTarget.health === 0;
        io.to(`room:${joined.room.id}`).emit("combat:hit", {
          actionId: raw.actionId,
          attackerId: joined.player.id,
          targetId: botTarget.id,
          targetType: "bot",
          weaponId: raw.weaponId,
          damage,
          health: botTarget.health,
          eliminated,
          headshot
        });
        if (eliminated) eliminateBot(joined.room, botTarget, joined.player);
      } else if (playerTarget) {
        const damage = headshot ? rule.headshotDamage ?? rule.damage : rule.damage;
        const shieldDamage = Math.min(playerTarget.shield, damage);
        playerTarget.shield -= shieldDamage;
        playerTarget.health = Math.max(0, playerTarget.health - (damage - shieldDamage));
        io.to(`room:${joined.room.id}`).emit("combat:hit", {
          actionId: raw.actionId,
          attackerId: joined.player.id,
          targetId: playerTarget.id,
          targetType: "player",
          weaponId: raw.weaponId,
          damage,
          health: playerTarget.health,
          shield: playerTarget.shield,
          eliminated: playerTarget.health === 0,
          headshot
        });
        if (playerTarget.health === 0 && !playerTarget.eliminated) {
          playerTarget.eliminated = true;
          io.to(`room:${joined.room.id}`).emit("player:eliminated", {
            playerId: playerTarget.id,
            eliminatedBy: joined.player.id
          });
          finishIfResolved(joined.room);
          emitRoomState(joined.room);
        }
      }
      return {
        hit: Boolean(botTarget || playerTarget),
        targetId: botTarget?.id ?? playerTarget?.id ?? null,
        targetType: botTarget ? "bot" : playerTarget ? "player" : null,
        headshot
      };
    });

    socket.on("disconnect", () => {
      const joined = findPlayer(socket.id);
      if (!joined) return;
      joined.player.connected = false;
      joined.player.disconnectedAt = now();
      io.to(`room:${joined.room.id}`).emit("player:disconnected", { playerId: joined.player.id });
      emitRoomState(joined.room);
      const timer = setTimeout(() => {
        disconnectTimers.delete(joined.player.id);
        if (joined.player.connected) return;
        joined.room.players.delete(joined.player.id);
        io.to(`room:${joined.room.id}`).emit("player:left", { playerId: joined.player.id });
        if (joined.room.hostPlayerId === joined.player.id) {
          joined.room.hostPlayerId = [...joined.room.players.values()].find((player) => player.connected)?.id ?? "";
        }
        if (joined.room.players.size === 0) rooms.delete(joined.room.id);
        else {
          if (joined.room.status === "in_progress") finishIfResolved(joined.room);
          emitRoomState(joined.room);
        }
      }, reconnectGraceMs);
      timer.unref();
      disconnectTimers.set(joined.player.id, timer);
    });
  });

  function trackAction(player: Player, actionId: string): void {
    player.recentActions.add(actionId);
    if (player.recentActions.size > 256) {
      const oldest = player.recentActions.values().next().value as string | undefined;
      if (oldest) player.recentActions.delete(oldest);
    }
  }

  function finishRoom(room: Room, reason: string, winnerId?: string): void {
    if (room.status === "finished") return;
    if (room.startTimer) clearTimeout(room.startTimer);
    room.startTimer = undefined;
    room.status = "finished";
    io.to(`room:${room.id}`).emit("game:finished", { roomId: room.id, reason, winnerId: winnerId ?? null });
  }

  return { app, httpServer, io, rooms, close: async () => {
    if (worldTimer) clearInterval(worldTimer);
    for (const timer of disconnectTimers.values()) clearTimeout(timer);
    for (const room of rooms.values()) if (room.startTimer) clearTimeout(room.startTimer);
    await new Promise<void>((resolve, reject) => {
      io.close((error) => error ? reject(error) : resolve());
    });
  } };
}
