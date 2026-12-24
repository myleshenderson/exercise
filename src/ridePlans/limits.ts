/** Limits enforced by `validateDefinition`. */
export const LIMITS = {
  minDurationS: 1,
  maxDurationS: 86_400,
  minCount: 1,
  maxCount: 100,
  maxRepeatDepth: 5,
  maxSteps: 10_000,
  maxTotalS: 86_400,
  maxPct: 300,
  minRpm: 20,
  maxRpm: 200,
  maxNameLength: 60,
  maxCueLength: 200,
} as const;
