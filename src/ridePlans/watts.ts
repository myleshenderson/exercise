/**
 * Power zones and watts. Zone n covers `[lower_n, lower_{n+1})` % FTP from `COGGAN_POWER_ZONES`;
 * Z7 has no upper edge.
 */
import { COGGAN_POWER_ZONES } from "../metrics/display.js";
import type { PowerTarget, ZoneNumber } from "./types.js";

const LOWER_PCT: readonly number[] = COGGAN_POWER_ZONES.zones.map((z) => z.minPct);

/** Lower edge of zone n, % FTP. */
export function zoneLowerPct(zone: ZoneNumber): number {
  return LOWER_PCT[zone - 1];
}

/** Lower edge of the next zone (exclusive upper edge of zone n), or null for Z7. */
export function zoneUpperPct(zone: ZoneNumber): number | null {
  return zone < LOWER_PCT.length ? LOWER_PCT[zone] : null;
}

/** The zone containing `pct` % FTP. Anything below Z2 (including negatives) is Z1. */
export function zoneForPct(pct: number): ZoneNumber {
  let zone = 1;
  for (let i = 0; i < LOWER_PCT.length; i++) if (pct >= LOWER_PCT[i]) zone = i + 1;
  return zone as ZoneNumber;
}

/** Zone label without the "Zn " prefix, e.g. "Threshold". */
export function zoneName(zone: ZoneNumber): string {
  return COGGAN_POWER_ZONES.zones[zone - 1].label.replace(/^Z\d+\s+/, "");
}

/** The zone a target counts toward: its own zone, or the zone of a pct range's midpoint. */
export function targetZone(target: PowerTarget): ZoneNumber {
  return target.kind === "zone" ? target.zone : zoneForPct((target.min_pct + target.max_pct) / 2);
}

export interface ResolvedPower {
  min_w: number | null;
  max_w: number | null;
  zone: ZoneNumber;
}

export function resolvePower(target: PowerTarget, ftpW: number): ResolvedPower {
  const w = (pct: number) => Math.round((pct * ftpW) / 100);
  if (target.kind === "pct") {
    return { min_w: w(target.min_pct), max_w: w(target.max_pct), zone: targetZone(target) };
  }
  const upper = zoneUpperPct(target.zone);
  return {
    min_w: target.zone === 1 ? null : w(zoneLowerPct(target.zone)),
    max_w: upper === null ? null : w(upper) - 1,
    zone: target.zone,
  };
}

/** "164–222 W", "Under 164 W" (Z1), "442 W+" (Z7), "272–284 W" (pct), "280 W" (pct, one value). */
export function formatPowerTarget(target: PowerTarget, ftpW: number): string {
  const { min_w, max_w } = resolvePower(target, ftpW);
  if (min_w === null && max_w !== null) return `Under ${max_w + 1} W`;
  if (max_w === null && min_w !== null) return `${min_w} W+`;
  if (min_w === max_w) return `${min_w} W`;
  return `${min_w}–${max_w} W`;
}
