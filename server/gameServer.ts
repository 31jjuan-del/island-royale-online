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
  AirState,
  Rotation3,
  Vector3,
  WeaponRule
} from "../shared/types.js";
import {
  createAircraftRoute,
  createStormSnapshot,
  terrainHeight
} from "../shared/worldSync.js";

type Player = PlayerSnapshot & {
  socketId: string;
  reconnectToken: string;
  disconnectedAt?: number;
  lastMovementAt?: number;
  spawned: boolean;
  recentActions: Set<string>;
  lastShotAt: Map<string, number>;
};

type Room = {
  id: string;
  name: string;
  inviteCode: string;
  isPrivate: boolean;
  status: RoomStatus;
  maxPlayers: number;
  hostPlayerId: string;
  players: Map<string, Player>;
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
  return { id, name, connected, position, rotation, movement, health, shield, eliminated, spawned, airState, lastSequence };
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
    )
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
  const weaponRules = options.weaponRules ?? {};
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
    const room: Room = {
      id: randomUUID(),
      name: roomName,
      inviteCode: makeInviteCode(),
      isPrivate: input.isPrivate === true,
      status: "waiting",
      maxPlayers: requestedMax,
      hostPlayerId: "",
      players: new Map(),
      createdAt: new Date(now()).toISOString(),
      worldSeed,
      aircraftRoute: createAircraftRoute(worldSeed, aircraftDurationMs),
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
      recentActions: new Set(),
      lastShotAt: new Map()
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
    if (room.isPrivate) {
      if (typeof input.inviteCode !== "string" || !safeEqual(room.inviteCode, input.inviteCode)) {
        throw new Error("An invite code is required to join a private room");
      }
    } else if (typeof input.inviteCode === "string" && !safeEqual(room.inviteCode, input.inviteCode)) {
      throw new Error("Invalid invite code");
    }
    const playerName = validName(input.playerName, "Player");
    const reconnecting = typeof input.reconnectToken === "string"
      ? [...room.players.values()].find((player) =>
        safeEqual(player.reconnectToken, input.reconnectToken as string))
      : undefined;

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
    const alive = [...room.players.values()].filter((player) => !player.eliminated);
    if (alive.length <= 1) finishRoom(room, "last_player_standing", alive[0]?.id);
    emitRoomState(room);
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
      if (elapsedSeconds === 0 || state.elapsedMs === 0) continue;
      for (const player of room.players.values()) {
        if (room.status !== "in_progress") break;
        if (!player.connected || !player.spawned || player.eliminated) continue;
        if (Math.hypot(player.position.x - state.center.x, player.position.z - state.center.z) > state.radius) {
          applyDamage(room, player, 3 * elapsedSeconds, "storm");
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
        client: ["room:create", "room:find", "room:join", "room:start", "room:finish", "player:spawn", "player:move", "player:air-state", "player:action", "combat:fire"],
        server: ["room:created", "room:joined", "room:state", "player:joined", "player:updated", "player:air-state", "player:health", "storm:state", "player:action", "combat:hit", "player:eliminated", "game:started", "game:finished", "server:error"]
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
        if (Math.abs(joined.player.position.y - ground) > 6) {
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
      const elapsedSeconds = joined.player.lastMovementAt === undefined
        ? 1
        : Math.max(0.05, Math.min(1, (now() - joined.player.lastMovementAt) / 1000));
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
      if (Math.hypot(dx, dy, dz) > maxMovementSpeed * elapsedSeconds + 1) {
        throw new Error("Movement exceeds the configured speed limit");
      }
      if (raw.movement !== undefined && (!isRecord(raw.movement) ||
        Object.values(raw.movement).some((value) => typeof value !== "boolean"))) {
        throw new Error("Movement flags must be boolean values");
      }
      joined.player.position = { ...raw.position };
      joined.player.rotation = { ...raw.rotation };
      joined.player.movement = raw.movement as Record<string, boolean> | undefined ?? {};
      joined.player.lastSequence = raw.sequence as number;
      joined.player.lastMovementAt = now();
      const update = {
        id: joined.player.id,
        position: joined.player.position,
        rotation: joined.player.rotation,
        movement: joined.player.movement,
        sequence: joined.player.lastSequence
      };
      socket.to(`room:${joined.room.id}`).emit("player:updated", update);
      return { sequence: joined.player.lastSequence };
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
        typeof raw.targetPlayerId !== "string") {
        throw new Error("Fire action requires actionId, weaponId and targetPlayerId");
      }
      if (joined.player.recentActions.has(raw.actionId)) return { duplicate: true };
      const rule = weaponRules[raw.weaponId];
      if (!rule) throw new Error("Weapon has no server-configured rule");
      const target = joined.room.players.get(raw.targetPlayerId);
      if (!target || !target.connected || target.eliminated || target.id === joined.player.id) {
        throw new Error("Target player is not available");
      }
      const lastShotAt = joined.player.lastShotAt.get(raw.weaponId) ?? 0;
      if (now() - lastShotAt < rule.cooldownMs) throw new Error("Weapon is on cooldown");
      const distance = Math.hypot(
        target.position.x - joined.player.position.x,
        target.position.y - joined.player.position.y,
        target.position.z - joined.player.position.z
      );
      if (distance > rule.range) throw new Error("Target is outside weapon range");
      if (!validVector(raw.origin, maxCoordinate) || !validVector(raw.direction, 1)) {
        throw new Error("Fire action origin/direction is invalid");
      }
      {
        if (Math.hypot(raw.origin.x - joined.player.position.x, raw.origin.y - joined.player.position.y,
          raw.origin.z - joined.player.position.z) > 8) throw new Error("Fire origin is too far from the server player position");
        const dx = target.position.x - raw.origin.x;
        const dy = target.position.y + 1.2 - raw.origin.y;
        const dz = target.position.z - raw.origin.z;
        const targetDistance = Math.hypot(dx, dy, dz);
        if (targetDistance <= 0 || targetDistance > rule.range) throw new Error("Target is outside weapon range");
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
        const dot = (dx * raw.direction.x + dy * raw.direction.y + dz * raw.direction.z) / targetDistance;
        if (dot < 0.985) throw new Error("Target is outside the aim cone");
      }

      trackAction(joined.player, raw.actionId);
      joined.player.lastShotAt.set(raw.weaponId, now());
      const shieldDamage = Math.min(target.shield, rule.damage);
      target.shield -= shieldDamage;
      target.health = Math.max(0, target.health - (rule.damage - shieldDamage));
      const result = {
        actionId: raw.actionId,
        attackerId: joined.player.id,
        targetId: target.id,
        weaponId: raw.weaponId,
        damage: rule.damage,
        health: target.health,
        shield: target.shield,
        eliminated: target.health === 0
      };
      io.to(`room:${joined.room.id}`).emit("combat:hit", result);
      if (target.health === 0 && !target.eliminated) {
        target.eliminated = true;
        io.to(`room:${joined.room.id}`).emit("player:eliminated", {
          playerId: target.id,
          eliminatedBy: joined.player.id
        });
        const alive = [...joined.room.players.values()].filter((player) => !player.eliminated);
        if (alive.length <= 1) finishRoom(joined.room, "last_player_standing", alive[0]?.id);
        emitRoomState(joined.room);
      }
      return { result };
    });

    socket.on("disconnect", () => {
      const joined = findPlayer(socket.id);
      if (!joined) return;
      joined.player.connected = false;
      joined.player.disconnectedAt = now();
      io.to(`room:${joined.room.id}`).emit("player:disconnected", { playerId: joined.player.id });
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
          if (joined.room.status === "in_progress") {
            const remaining = [...joined.room.players.values()].filter((player) => player.connected && !player.eliminated);
            if (remaining.length <= 1) finishRoom(joined.room, "last_player_standing", remaining[0]?.id);
          }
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
