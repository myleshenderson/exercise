import { describe, expect, it } from "vitest";
import { formatPowerTarget, resolvePower, zoneForPct, zoneName } from "./watts.js";
import type { ZoneNumber } from "./types.js";

const FTP = 293;
const zone = (z: ZoneNumber) => ({ kind: "zone" as const, zone: z });

describe("watts at FTP 293", () => {
  it("resolves zone targets", () => {
    expect(resolvePower(zone(1), FTP)).toEqual({ min_w: null, max_w: 163, zone: 1 });
    expect(resolvePower(zone(2), FTP)).toEqual({ min_w: 164, max_w: 222, zone: 2 });
    expect(resolvePower(zone(4), FTP)).toEqual({ min_w: 267, max_w: 310, zone: 4 });
    expect(resolvePower(zone(7), FTP)).toEqual({ min_w: 442, max_w: null, zone: 7 });
  });

  it("resolves pct targets with the midpoint's zone", () => {
    expect(resolvePower({ kind: "pct", min_pct: 93, max_pct: 97 }, FTP)).toEqual({ min_w: 272, max_w: 284, zone: 4 });
    expect(resolvePower({ kind: "pct", min_pct: 103, max_pct: 109 }, FTP).zone).toBe(5);
  });

  it("formats display text", () => {
    expect(formatPowerTarget(zone(1), FTP)).toBe("Under 164 W");
    expect(formatPowerTarget(zone(2), FTP)).toBe("164–222 W");
    expect(formatPowerTarget(zone(4), FTP)).toBe("267–310 W");
    expect(formatPowerTarget(zone(7), FTP)).toBe("442 W+");
    expect(formatPowerTarget({ kind: "pct", min_pct: 93, max_pct: 97 }, FTP)).toBe("272–284 W");
    expect(formatPowerTarget({ kind: "pct", min_pct: 100, max_pct: 100 }, FTP)).toBe("293 W");
  });

  it("follows a new FTP", () => {
    expect(formatPowerTarget(zone(2), 300)).toBe("168–227 W");
  });
});

describe("zones", () => {
  it("each zone runs from its lower edge up to, not including, the next", () => {
    expect(zoneForPct(0)).toBe(1);
    expect(zoneForPct(55.9)).toBe(1);
    expect(zoneForPct(56)).toBe(2);
    expect(zoneForPct(90.9)).toBe(3);
    expect(zoneForPct(91)).toBe(4);
    expect(zoneForPct(105.9)).toBe(4);
    expect(zoneForPct(106)).toBe(5);
    expect(zoneForPct(151)).toBe(7);
    expect(zoneForPct(300)).toBe(7);
  });

  it("names zones without the Zn prefix", () => {
    expect(zoneName(4)).toBe("Threshold");
    expect(zoneName(7)).toBe("Neuromuscular");
  });
});
