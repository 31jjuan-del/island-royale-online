import type { AircraftRoute, StormSnapshot, Vector3 } from "./types.js";

export type ChestSpawn = {
  id: string;
  position: Vector3;
  rotation: number;
};

function createWorldRandom(seed: number, domain: number): () => number {
  return createSeededRandom((seed ^ domain) >>> 0);
}

export function createSeededRandom(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let value = state;
    value = Math.imul(value ^ (value >>> 15), value | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 0x1_0000_0000;
  };
}

export function createBotLandPositions(seed: number, count = 14): Vector3[] {
  const random = createWorldRandom(seed, 0x0b07_2024);
  const positions: Vector3[] = [];
  for (let index = 0; index < count; index += 1) {
    let position: Vector3 | undefined;
    for (let attempt = 0; attempt < 20_000; attempt += 1) {
      const x = (random() - 0.5) * 320;
      const z = (random() - 0.5) * 320;
      const y = terrainHeight(x, z);
      if (y >= 3) {
        position = { x, y, z };
        break;
      }
    }
    if (!position) throw new Error("Unable to generate a valid bot landing position");
    positions.push(position);
  }
  return positions;
}

export function createChestSpawns(seed: number, count = 22): ChestSpawn[] {
  const random = createWorldRandom(seed, 0x10ad_2024);
  const chests: ChestSpawn[] = [];
  for (let attempt = 0; chests.length < count && attempt < count * 20_000; attempt += 1) {
    const x = (random() - 0.5) * 340;
    const z = (random() - 0.5) * 340;
    const y = terrainHeight(x, z);
    if (y <= 2.5) continue;
    const index = chests.length;
    chests.push({
      id: `chest-${index + 1}`,
      position: { x, y, z },
      rotation: random() * Math.PI * 2
    });
  }
  if (chests.length !== count) throw new Error("Unable to generate the configured chests");
  return chests;
}

function smoothstep(value: number, lower: number, upper: number): number {
  const amount = Math.min(1, Math.max(0, (value - lower) / (upper - lower)));
  return amount * amount * (3 - 2 * amount);
}

function hashNoise(x: number, y: number): number {
  const value = Math.sin(x * 127.1 + y * 311.7) * 43758.5453;
  return value - Math.floor(value);
}

function valueNoise(x: number, y: number): number {
  const x0 = Math.floor(x);
  const y0 = Math.floor(y);
  const u = smoothstep(x - x0, 0, 1);
  const v = smoothstep(y - y0, 0, 1);
  return hashNoise(x0, y0) * (1 - u) * (1 - v) +
    hashNoise(x0 + 1, y0) * u * (1 - v) +
    hashNoise(x0, y0 + 1) * (1 - u) * v +
    hashNoise(x0 + 1, y0 + 1) * u * v;
}

function fractalNoise(x: number, y: number): number {
  let amplitude = 0.5;
  let sum = 0;
  for (let octave = 0; octave < 5; octave += 1) {
    sum += amplitude * valueNoise(x, y);
    x *= 2;
    y *= 2;
    amplitude *= 0.5;
  }
  return sum;
}

export function terrainHeight(x: number, z: number): number {
  const mask = Math.max(0, 1 - (x * x + z * z) / 44_000);
  const height = fractalNoise(x * 0.011 + 3, z * 0.011 + 7) * 46 * Math.pow(mask, 0.8) - 5 +
    mask * 3 +
    (valueNoise(x * 0.045, z * 0.045) - 0.5) * 8 * mask +
    (valueNoise(x * 0.13, z * 0.13) - 0.5) * 1.6 * mask;
  const terrainMask = smoothstep(Math.hypot(x + 62, z - 38) / 42, 0.2, 1);
  return height * terrainMask - 3.5 * (1 - terrainMask);
}

export function createAircraftRoute(seed: number, durationMs = 10_000): AircraftRoute {
  const random = createSeededRandom((seed ^ 0xa511e9b3) >>> 0);
  const angle = random() * Math.PI * 2;
  const radius = 190 + random() * 18;
  const sideX = Math.cos(angle);
  const sideZ = Math.sin(angle);
  const crossX = -sideZ;
  const crossZ = sideX;
  const offset = (random() - 0.5) * 72;
  const start: Vector3 = {
    x: -sideX * radius + crossX * offset,
    y: 116 + random() * 18,
    z: -sideZ * radius + crossZ * offset
  };
  const end: Vector3 = {
    x: sideX * radius - crossX * offset,
    y: 116 + random() * 18,
    z: sideZ * radius - crossZ * offset
  };
  return { start, end, durationMs };
}

export function createStormSnapshot(
  startedAt: number | null,
  serverNow: number,
  aircraftDurationMs: number,
  stormStartDelayMs: number,
  initialRadius: number
): StormSnapshot {
  const elapsedMs = startedAt === null
    ? 0
    : Math.max(0, serverNow - startedAt - aircraftDurationMs - stormStartDelayMs);
  return {
    center: { x: 25, y: 0, z: -15 },
    radius: Math.max(18, initialRadius - elapsedMs / 1000 * 1.4),
    elapsedMs
  };
}
