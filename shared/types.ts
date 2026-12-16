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
  headshotDamage?: number;
  magazineSize?: number;
  reserveAmmo?: number;
  reloadMs?: number;
};

export type WeaponInventory = {
  magazine: number;
  reserve: number;
};

export type InventorySnapshot = {
  weapons: Record<string, WeaponInventory>;
  selectedWeaponId: string;
  medkits: number;
  shieldCells: number;
};

export type BotAirState = "plane" | "dive" | "chute" | "landed";
export type BotBehaviorState = "dropping" | "patrol" | "chasing" | "attacking" | "eliminated";

export type BotSnapshot = {
  id: string;
  position: Vector3;
  rotation: Rotation3;
  landPosition: Vector3;
  health: number;
  maxHealth: number;
  eliminated: boolean;
  state: BotBehaviorState;
  airState: BotAirState;
  visible: boolean;
  targetPlayerId: string | null;
  targetBotId: string | null;
  movement: { moving: boolean; aiming: boolean; firing: boolean };
  eliminatedAt: number | null;
};

export type ChestSnapshot = {
  id: string;
  position: Vector3;
  rotation: number;
  opened: boolean;
};

export type LootType = "ammo" | "med" | "shield";

export type LootSnapshot = {
  id: string;
  type: LootType;
  amount: number;
  position: Vector3;
  spawnedAt: number;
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
  inventory: InventorySnapshot;
};

export type RoomSnapshot = {
  id: string;
  name: string;
  isPrivate: boolean;
  status: RoomStatus;
  hostPlayerId: string;
  maxPlayers: number;
  minPlayersToStart: number;
  players: PlayerSnapshot[];
  createdAt: string;
  worldSeed: number;
  aircraftRoute: AircraftRoute;
  startedAt: number | null;
  serverNow: number;
  storm: StormSnapshot;
  bots: BotSnapshot[];
  chests: ChestSnapshot[];
  loot: LootSnapshot[];
};

export type SocketAck<T = Record<string, unknown>> =
  | ({ ok: true } & T)
  | { ok: false; error: { code: string; message: string } };
