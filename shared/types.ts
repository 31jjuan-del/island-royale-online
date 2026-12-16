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

export type RoomStatus = "lobby" | "playing" | "finished";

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
  lastSequence: number;
};

export type RoomSnapshot = {
  id: string;
  name: string;
  isPrivate: boolean;
  status: RoomStatus;
  maxPlayers: number;
  players: PlayerSnapshot[];
  createdAt: string;
};

export type SocketAck<T = Record<string, unknown>> =
  | ({ ok: true } & T)
  | { ok: false; error: { code: string; message: string } };
