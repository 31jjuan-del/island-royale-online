import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import express, { type ErrorRequestHandler } from "express";
import cors from "cors";
import { createServer, type Server as HttpServer } from "node:http";
import { Server, type Socket } from "socket.io";
import type {
  PlayerSnapshot,
  RoomSnapshot,
  RoomStatus,
  Rotation3,
  Vector3,
  WeaponRule
} from "../shared/types.js";

type Player = PlayerSnapshot & {
  socketId: string;
  reconnectToken: string;
  disconnectedAt?: number;
  lastMovementAt?: number;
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
  const { id, name, connected, position, rotation, movement, health, shield, eliminated, lastSequence } = player;
  return { id, name, connected, position, rotation, movement, health, shield, eliminated, lastSequence };
}

function snapshot(room: Room): RoomSnapshot {
  return {
    id: room.id,
    name: room.name,
    isPrivate: room.isPrivate,
    status: room.status,
    maxPlayers: room.maxPlayers,
    players: [...room.players.values()].map(publicPlayer),
    createdAt: room.createdAt
  };
}

export function createGameServer(options: GameServerOptions = {}) {
  const maxPlayers = options.maxPlayers ?? 16;
  const reconnectGraceMs = options.reconnectGraceMs ?? 30_000;
  const initialHealth = options.initialHealth ?? 100;
  const initialShield = options.initialShield ?? 0;
  const maxCoordinate = options.maxCoordinate ?? 10_000;
  const maxMovementSpeed = options.maxMovementSpeed ?? 100;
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
  const appOrigin = options.allowedOrigin ?? "*";

  app.disable("x-powered-by");
  app.use(cors({ origin: appOrigin === "*" ? true : appOrigin }));
  app.use(express.json({ limit: "32kb" }));
  app.use(express.static(process.cwd(), {
    index: "Island_Royale_Animaciones_Pro.html",
    extensions: ["html"]
  }));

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
    const room: Room = {
      id: randomUUID(),
      name: roomName,
      inviteCode: makeInviteCode(),
      isPrivate: input.isPrivate === true,
      status: "lobby",
      maxPlayers: requestedMax,
      hostPlayerId: "",
      players: new Map(),
      createdAt: new Date(now()).toISOString()
    };
    rooms.set(room.id, room);
    return room;
  }

  function publicRoom(room: Room) {
    return {
      ...snapshot(room),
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
        !player.connected && safeEqual(player.reconnectToken, input.reconnectToken as string))
      : undefined;

    if (reconnecting) {
      const timer = disconnectTimers.get(reconnecting.id);
      if (timer) clearTimeout(timer);
      disconnectTimers.delete(reconnecting.id);
      reconnecting.connected = true;
      reconnecting.socketId = socket.id;
      reconnecting.disconnectedAt = undefined;
      reconnecting.name = playerName;
      socket.join(`room:${room.id}`);
      io.to(`room:${room.id}`).emit("player:reconnected", publicPlayer(reconnecting));
      return { room, player: reconnecting, reconnected: true };
    }

    if (room.status !== "lobby") throw new Error("Game has already started");
    if (room.players.size >= room.maxPlayers) throw new Error("Room is full");
    const player = addPlayer(room, socket, playerName);
    io.to(`room:${room.id}`).emit("player:joined", publicPlayer(player));
    return { room, player, reconnected: false };
  }

  function emitRoomState(room: Room): void {
    io.to(`room:${room.id}`).emit("room:state", snapshot(room));
  }

  app.get("/api/health", (_request, response) => {
    response.json({ status: "ok", service: "island-royale-online", rooms: rooms.size });
  });

  app.get("/api/rooms", (request, response) => {
    const requestedLimit = Number(request.query.limit ?? 50);
    const limit = Number.isSafeInteger(requestedLimit) ? Math.min(Math.max(requestedLimit, 1), 100) : 50;
    const listed = [...rooms.values()]
      .filter((room) => !room.isPrivate && room.status === "lobby" &&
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
      if (room.status !== "lobby" || room.players.size >= room.maxPlayers) {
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
        client: ["room:create", "room:find", "room:join", "room:start", "room:finish", "player:move", "player:action", "combat:fire"],
        server: ["room:created", "room:joined", "room:state", "player:joined", "player:updated", "player:action", "combat:hit", "player:eliminated", "game:started", "game:finished", "server:error"]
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
      const room = makeRoom(raw);
      const player = addPlayer(room, socket, validName(raw.playerName, "Host"));
      const response = {
        room: snapshot(room),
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
        candidate.status === "lobby" && candidate.players.size < candidate.maxPlayers);
      return room ? { room: publicRoom(room) } : { room: null };
    });

    register(socket, "room:join", (raw) => {
      if (!isRecord(raw)) throw new Error("Request body must be an object");
      const joined = joinRoom(socket, raw as JoinInput);
      const response = {
        room: snapshot(joined.room),
        playerId: joined.player.id,
        reconnectToken: joined.player.reconnectToken,
        reconnected: joined.reconnected
      };
      socket.emit("room:joined", response);
      emitRoomState(joined.room);
      return response;
    });

    register(socket, "room:start", (raw) => {
      const joined = findPlayer(socket.id);
      if (!joined) throw new Error("Join a room before starting a game");
      if (joined.room.hostPlayerId !== joined.player.id) throw new Error("Only the host can start the game");
      if (joined.room.status !== "lobby") throw new Error("Game is not in the lobby");
      joined.room.status = "playing";
      io.to(`room:${joined.room.id}`).emit("game:started", snapshot(joined.room));
      return { status: joined.room.status };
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
      if (typeof raw.sequence === "number" && raw.sequence <= joined.player.lastSequence) {
        return { ignored: true, reason: "stale_sequence" };
      }
      if (joined.room.status !== "playing") throw new Error("Movement is only accepted during a game");
      const elapsedSeconds = joined.player.lastMovementAt === undefined
        ? 1
        : Math.max(0.05, Math.min(1, (now() - joined.player.lastMovementAt) / 1000));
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
      if (joined.room.status !== "playing") throw new Error("Actions are only accepted during a game");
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
      if (joined.room.status !== "playing") throw new Error("Combat is only accepted during a game");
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
      if (raw.origin !== undefined || raw.direction !== undefined) {
        if (!validVector(raw.origin, maxCoordinate) || !validVector(raw.direction, 1)) {
          throw new Error("Fire action origin/direction is invalid");
        }
        const dx = target.position.x - raw.origin.x;
        const dy = target.position.y - raw.origin.y;
        const dz = target.position.z - raw.origin.z;
        const targetDistance = Math.hypot(dx, dy, dz);
        if (targetDistance > rule.range) throw new Error("Target is outside weapon range");
        const directionLength = Math.hypot(raw.direction.x, raw.direction.y, raw.direction.z);
        if (directionLength < 0.999 || directionLength > 1.001) {
          throw new Error("Fire direction must be normalized");
        }
        const dot = (dx * raw.direction.x + dy * raw.direction.y + dz * raw.direction.z) / targetDistance;
        if (dot < 0.985) throw new Error("Target is outside the aim cone");
      }

      trackAction(joined.player, raw.actionId);
      joined.player.lastShotAt.set(raw.weaponId, now());
      let damage = rule.damage;
      const shieldDamage = Math.min(target.shield, damage);
      target.shield -= shieldDamage;
      damage -= shieldDamage;
      target.health = Math.max(0, target.health - damage);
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
        else emitRoomState(joined.room);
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
    room.status = "finished";
    io.to(`room:${room.id}`).emit("game:finished", { roomId: room.id, reason, winnerId: winnerId ?? null });
  }

  return { app, httpServer, io, rooms, close: async () => {
    for (const timer of disconnectTimers.values()) clearTimeout(timer);
    await new Promise<void>((resolve, reject) => {
      io.close((error) => error ? reject(error) : resolve());
    });
  } };
}
