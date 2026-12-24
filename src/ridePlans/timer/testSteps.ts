import { assignIds } from "../ids.js";
import { flatten } from "../flatten.js";
import { LONG_ENDURANCE, ZONE_4_INTERVALS } from "../examples.js";
import { counterGen } from "../testSupport.js";

/** Zone 4 intervals: 5 warmup steps (660 s), 7 efforts of 300 s with 6 rests of 120 s, 120 s cooldown; 3600 s. */
export const zone4Steps = () => flatten(assignIds(ZONE_4_INTERVALS.definition, counterGen()));
/** Long endurance: 3 × (3000 s endurance, 600 s tempo); 10800 s. */
export const longSteps = () => flatten(assignIds(LONG_ENDURANCE.definition, counterGen()));
