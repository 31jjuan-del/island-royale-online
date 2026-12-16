import type { WeaponRule } from "../shared/types.js";

function readInteger(name: string, fallback: number, minimum: number): number {
  const raw = process.env[name];
  if (raw === undefined) return fallback;
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < minimum) {
    throw new Error(`${name} must be an integer greater than or equal to ${minimum}`);
  }
  return value;
}

function readFiniteNumber(name: string, fallback: number, minimum: number): number {
  const raw = process.env[name];
  if (raw === undefined) return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value) || value < minimum) {
    throw new Error(`${name} must be a finite number greater than or equal to ${minimum}`);
  }
  return value;
}

function readWeaponRules(): Record<string, WeaponRule> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(process.env.WEAPON_RULES_JSON ?? "{}");
  } catch {
    throw new Error("WEAPON_RULES_JSON must contain valid JSON");
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error("WEAPON_RULES_JSON must be a JSON object");
  }
  for (const [weaponId, value] of Object.entries(parsed)) {
    if (
      !weaponId ||
      typeof value !== "object" ||
      value === null ||
      !Number.isFinite((value as WeaponRule).damage) ||
      (value as WeaponRule).damage <= 0 ||
      !Number.isFinite((value as WeaponRule).range) ||
      (value as WeaponRule).range <= 0 ||
      !Number.isSafeInteger((value as WeaponRule).cooldownMs) ||
      (value as WeaponRule).cooldownMs < 0
    ) {
      throw new Error(`Invalid weapon rule for "${weaponId}"`);
    }
  }
  return parsed as Record<string, WeaponRule>;
}

export const config = {
  port: readInteger("PORT", 3000, 1),
  roomMaxPlayers: readInteger("ROOM_MAX_PLAYERS", 16, 2),
  reconnectGraceMs: readInteger("RECONNECT_GRACE_MS", 30_000, 0),
  playerStartHealth: readFiniteNumber("PLAYER_START_HEALTH", 100, 1),
  playerStartShield: readFiniteNumber("PLAYER_START_SHIELD", 0, 0),
  clientOrigin: process.env.CLIENT_ORIGIN ?? "*",
  weaponRules: Object.keys(readWeaponRules()).length
    ? readWeaponRules()
    : {
        RIFLE: { damage: 25, range: 90, cooldownMs: 110 },
        PISTOLA: { damage: 34, range: 48, cooldownMs: 280 }
      }
};
