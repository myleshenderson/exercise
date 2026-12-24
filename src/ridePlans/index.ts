// Public API of the ride plan format (AI-893). Pure: no React, no DataLayer, no I/O.
export type {
  CadenceTarget,
  IdGenerator,
  Item,
  ItemInput,
  PowerTarget,
  Repeat,
  RepeatInput,
  RidePlanDefinition,
  RidePlanDefinitionInput,
  RidePlanError,
  Section,
  SectionInput,
  ValidationResult,
  ZoneNumber,
} from "./types.js";
export { LIMITS } from "./limits.js";
export {
  cadenceTargetSchema,
  itemInputSchema,
  itemSchema,
  powerTargetSchema,
  ridePlanDefinitionInputSchema,
  ridePlanDefinitionSchema,
} from "./schemas.js";
export { measure, validateDefinition } from "./validate.js";
export { normalizeDefinition, normalizeItem } from "./normalize.js";
export { assignIds, assignItemIds, collectIds, defaultIdGenerator } from "./ids.js";
export { flatten, summarize } from "./flatten.js";
export type { RepeatPathEntry, RidePlanSummary, Step, ZoneKey } from "./flatten.js";
export {
  formatPowerTarget,
  resolvePower,
  targetZone,
  zoneForPct,
  zoneLowerPct,
  zoneName,
  zoneUpperPct,
} from "./watts.js";
export type { ResolvedPower } from "./watts.js";
export { applyEdits, editOpSchema, editOpsSchema } from "./edits.js";
export type { EditOp, EditResult, UpdateSet } from "./edits.js";
export { EXAMPLE_RIDES, LONG_ENDURANCE, OVER_UNDERS, RECOVERY_SPIN, ZONE_4_INTERVALS } from "./examples.js";
export type { ExampleRide } from "./examples.js";
