/** The four rides from Myles's "Ride timer brief" (2026-12-24), as input definitions. */
import type { RidePlanDefinitionInput, SectionInput, ZoneNumber } from "./types.js";

const zone = (name: string, z: ZoneNumber, duration_s: number): SectionInput => ({
  type: "section",
  name,
  duration_s,
  power: { kind: "zone", zone: z },
});

const pct = (name: string, min_pct: number, max_pct: number, duration_s: number): SectionInput => ({
  type: "section",
  name,
  duration_s,
  power: { kind: "pct", min_pct, max_pct },
});

export interface ExampleRide {
  name: string;
  definition: RidePlanDefinitionInput;
}

/** 1:00:00. Seven efforts with six rests between: one repeat ×7, `skip_last: 1`. */
export const ZONE_4_INTERVALS: ExampleRide = {
  name: "Zone 4 intervals",
  definition: {
    format: 1,
    items: [
      zone("Warmup: easy", 1, 120),
      zone("Warmup: settle in", 2, 300),
      zone("Warmup: build", 3, 120),
      zone("Warmup: ease off", 2, 60),
      zone("Warmup: get ready", 1, 60),
      { type: "repeat", count: 7, skip_last: 1, items: [zone("Effort", 4, 300), zone("Rest", 1, 120)] },
      zone("Cooldown", 1, 120),
    ],
  },
};

/** 20:00 at 85–95 rpm, no power target. */
export const RECOVERY_SPIN: ExampleRide = {
  name: "Recovery spin",
  definition: {
    format: 1,
    items: [{ type: "section", name: "Spin", duration_s: 1200, cadence: { min_rpm: 85, max_rpm: 95 } }],
  },
};

/** 1:00:00. Three sets of three over-unders, each set followed by a recovery. */
export const OVER_UNDERS: ExampleRide = {
  name: "Over-unders",
  definition: {
    format: 1,
    items: [
      zone("Warmup", 2, 600),
      {
        type: "repeat",
        count: 3,
        items: [
          { type: "repeat", count: 3, items: [pct("Under", 93, 97, 120), pct("Over", 103, 107, 60)] },
          zone("Recover", 1, 300),
        ],
      },
      zone("Cooldown", 1, 480),
    ],
  },
};

/** 3:00:00. Three blocks of 50 minutes endurance and 10 minutes tempo. */
export const LONG_ENDURANCE: ExampleRide = {
  name: "Long endurance",
  definition: {
    format: 1,
    items: [{ type: "repeat", count: 3, items: [zone("Endurance", 2, 3000), zone("Tempo", 3, 600)] }],
  },
};

export const EXAMPLE_RIDES: readonly ExampleRide[] = [ZONE_4_INTERVALS, RECOVERY_SPIN, OVER_UNDERS, LONG_ENDURANCE];
