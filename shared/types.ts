export type Vector3 = {
  x: number;
  y: number;
  z: number;
};

export type Rotation3 = {
  x: number;
  y: number;
  z: number;
};

export type RoomStatus = "waiting" | "starting" | "in_progress" | "finished";

export type AirState = "plane" | "dive" | "chute" | "landed";

export type AircraftRoute = {
  start: Vector3;
  end: Vector3;
  durationMs: number;
};

export type StormSnapshot = {
  center: Vector3;
  radius: number;
  elapsedMs: number;
};

export type WeaponRule = {
  damage: number;
  range: number;
  cooldownMs: number;
};

export type PlayerSnapshot = {
  id: string;
  name: string;
  connected: boolean;
  position: Vector3;
  rotation: Rotation3;
  movement: Record<string, boolean>;
  health: number;
  shield: number;
  eliminated: boolean;
  spawned: boolean;
  airState: AirState | null;
  lastSequence: number;
};

export type RoomSnapshot = {
  id: string;
  name: string;
  isPrivate: boolean;
  status: RoomStatus;
  hostPlayerId: string;
  maxPlayers: number;
  players: PlayerSnapshot[];
  createdAt: string;
  worldSeed: number;
  aircraftRoute: AircraftRoute;
  startedAt: number | null;
  serverNow: number;
  storm: StormSnapshot;
};

export type SocketAck<T = Record<string, unknown>> =
  | ({ ok: true } & T)
  | { ok: false; error: { code: string; message: string } };
