import type { IdGenerator } from "./types.js";

/** Deterministic ids: s_000001, r_000002, ... */
export function counterGen(): IdGenerator {
  let n = 0;
  return (kind) => `${kind === "section" ? "s" : "r"}_${String(++n).padStart(6, "0")}`;
}
