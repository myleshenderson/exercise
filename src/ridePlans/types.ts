/**
 * The ride plan format (AI-893, epic AI-892). A plan is a tree of timed sections and repeats;
 * storage, the MCP tools and the timer screens all read and write this shape. Watts are never
 * stored: power targets are zones or % FTP and are resolved against the current FTP on read.
 */

export type ZoneNumber = 1 | 2 | 3 | 4 | 5 | 6 | 7;

export type PowerTarget =
  | { kind: "zone"; zone: ZoneNumber }
  | { kind: "pct"; min_pct: number; max_pct: number }; // inclusive range of % FTP

export type CadenceTarget = { min_rpm: number; max_rpm: number }; // inclusive

export interface Section {
  type: "section";
  id: string;
  duration_s: number;
  name?: string;
  cue?: string;
  power?: PowerTarget;
  cadence?: CadenceTarget;
}

export interface Repeat {
  type: "repeat";
  id: string;
  count: number;
  /** Trailing body items left out of the final iteration (only when `count > 1`). */
  skip_last?: number;
  name?: string;
  items: Item[];
}

export type Item = Section | Repeat;

export interface RidePlanDefinition {
  format: 1;
  items: Item[];
}

/** The same shapes before ids are assigned (what a caller sends to create or insert). */
export type SectionInput = Omit<Section, "id">;

export interface RepeatInput {
  type: "repeat";
  count: number;
  skip_last?: number;
  name?: string;
  items: ItemInput[];
}

export type ItemInput = SectionInput | RepeatInput;

export interface RidePlanDefinitionInput {
  format: 1;
  items: ItemInput[];
}

export interface RidePlanError {
  /** The item's id, when the error is about an item that has one. */
  id?: string;
  /** Human path, e.g. `items[2].items[0]`, or `ops[1]` for an edit op. */
  path: string;
  message: string;
}

export type ValidationResult = { ok: true } | { ok: false; errors: RidePlanError[] };

/** Returns a fresh id for an item of the given kind (`s_…` / `r_…` by default). */
export type IdGenerator = (kind: "section" | "repeat") => string;
