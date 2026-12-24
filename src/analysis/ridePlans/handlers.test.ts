// @vitest-environment node
import { describe, expect, it } from "vitest";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { EXAMPLE_RIDES, OVER_UNDERS, RECOVERY_SPIN, ZONE_4_INTERVALS, type EditOp } from "../../ridePlans/index.js";
import { clockTime, createRidePlanToolHandlers, RIDE_PLAN_TOOL_NAMES, type RidePlanToolHandlers } from "./handlers.js";
import { countingIds, mockRidePlanPort, type MockRidePlanPort } from "./testSupport.js";

const MISSING = "f0000000-0000-4000-8000-00000000ffff";

function setup(ftp?: MockRidePlanPort["ftp"]): { port: MockRidePlanPort; tools: RidePlanToolHandlers } {
  const port = mockRidePlanPort(ftp);
  return { port, tools: createRidePlanToolHandlers((run) => run(port), { idGenerator: countingIds() }) };
}

const text = (r: CallToolResult) => (r.content[0] as { text: string }).text;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const body = (r: CallToolResult): any => {
  expect(r.isError, text(r)).toBeFalsy();
  return JSON.parse(text(r));
};
const errorText = (r: CallToolResult) => {
  expect(r.isError).toBe(true);
  return text(r);
};

async function createZone4(tools: RidePlanToolHandlers) {
  return body(await tools.create_ride_plan({ name: ZONE_4_INTERVALS.name, definition: ZONE_4_INTERVALS.definition }));
}

describe("ride plan tools", () => {
  it("covers the nine tools", () => {
    const { tools } = setup();
    expect(Object.keys(tools).sort()).toEqual([...RIDE_PLAN_TOOL_NAMES].sort());
  });

  it("clockTime prints m:ss under an hour and h:mm:ss from an hour", () => {
    expect(clockTime(3420)).toBe("57:00");
    expect(clockTime(3600)).toBe("1:00:00");
    expect(clockTime(1200)).toBe("20:00");
    expect(clockTime(10_800)).toBe("3:00:00");
    expect(clockTime(65)).toBe("1:05");
  });
});

describe("create_ride_plan", () => {
  it("creates all four example rides, each as version 1 with ids on every item", async () => {
    const { tools, port } = setup();
    const expected = { "Zone 4 intervals": 3600, "Recovery spin": 1200, "Over-unders": 3600, "Long endurance": 10_800 };
    for (const ride of EXAMPLE_RIDES) {
      const plan = body(await tools.create_ride_plan({ name: ride.name, definition: ride.definition }));
      expect(plan).toMatchObject({ saved: true, name: ride.name, version: 1, change: "create" });
      expect(plan.plan_id).toMatch(/^[0-9a-f-]{36}$/);
      expect(plan.total_s).toBe(expected[ride.name as keyof typeof expected]);
      const ids: string[] = [];
      const walk = (items: { id: string; items?: unknown[] }[]) =>
        items.forEach((i) => {
          ids.push(i.id);
          if (i.items) walk(i.items as { id: string }[]);
        });
      walk(plan.items);
      expect(ids.every((id) => /^[sr]_\d{6}$/.test(id))).toBe(true);
    }
    expect(port.writes).toEqual(["create create", "create create", "create create", "create create"]);
    const { plans } = body(await tools.list_ride_plans({}));
    expect(plans.map((p: { name: string }) => p.name).sort()).toEqual(EXAMPLE_RIDES.map((r) => r.name).sort());
  });

  it("shows the full tree: ids, durations, targets with watts at the FTP, cadence, cue, totals and time in zone", async () => {
    const { tools } = setup({ ftp_w: 293, source: "manual" });
    const plan = await createZone4(tools);
    expect(plan).toMatchObject({
      ftp_w: 293,
      ftp_source: "manual",
      ftp_note: null,
      total_s: 3600,
      total_time: "1:00:00",
      step_count: 19, // 5 warmup + 7 efforts + 6 rests + cooldown
    });
    const repeat = plan.items[5];
    expect(repeat).toMatchObject({ type: "repeat", count: 7, skip_last: 1, duration_s: 7 * 300 + 6 * 120, step_count: 13 });
    expect(repeat.items[0]).toEqual({
      type: "section",
      id: repeat.items[0].id,
      name: "Effort",
      duration_s: 300,
      power: { kind: "zone", zone: 4 },
      target: { zone: 4, zone_name: "Threshold", pct_ftp: "91% up to 106% FTP", watts: "267–310 W", min_w: 267, max_w: 310 },
      cadence: null,
      cue: null,
    });
    expect(plan.items[0].target).toMatchObject({ pct_ftp: "under 56% FTP", watts: "Under 164 W", min_w: null, max_w: 163 });
    const zones = Object.fromEntries(plan.time_in_zone_s.map((z: { zone: number | null; seconds: number }) => [String(z.zone), z.seconds]));
    expect(zones).toEqual({ "1": 120 + 60 + 6 * 120 + 120, "2": 360, "3": 120, "4": 2100, "5": 0, "6": 0, "7": 0, null: 0 });

    const spin = body(await tools.create_ride_plan({ name: RECOVERY_SPIN.name, definition: RECOVERY_SPIN.definition }));
    expect(spin.items[0]).toMatchObject({ power: null, target: null, cadence: { min_rpm: 85, max_rpm: 95 } });
    expect(spin.time_in_zone_s.at(-1)).toEqual({ zone: null, name: "No power target", seconds: 1200 });

    const ou = body(await tools.create_ride_plan({ name: OVER_UNDERS.name, definition: OVER_UNDERS.definition }));
    const under = ou.items[1].items[0].items[0];
    expect(under.target).toMatchObject({ zone: 4, pct_ftp: "93–97% FTP", watts: "272–284 W" });
  });

  it("a dry run validates and shows the plan but saves nothing", async () => {
    const { tools, port } = setup();
    const plan = body(await tools.create_ride_plan({ name: "Try", definition: ZONE_4_INTERVALS.definition, dry_run: true }));
    expect(plan).toMatchObject({ saved: false, plan_id: null, version: 1, created_at: null, total_s: 3600 });
    expect(port.writes).toEqual([]);
    expect(body(await tools.list_ride_plans({}))).toEqual({ plans: [] });
  });

  it("an invalid plan saves nothing and lists every problem", async () => {
    const { tools, port } = setup();
    const r = await tools.create_ride_plan({
      name: "Bad",
      definition: {
        format: 1,
        items: [
          { type: "section", duration_s: 0 },
          { type: "repeat", count: 2, skip_last: 5, items: [{ type: "section", duration_s: 60, power: { kind: "pct", min_pct: 110, max_pct: 100 } }] },
        ],
      },
    });
    expect(errorText(r)).toBe(
      [
        "create_ride_plan failed: the plan is not valid, so nothing was saved (3 problems):",
        "- section items[0]: duration_s must be at least 1",
        "- repeat items[1]: skip_last must be at most 0 (one less than the number of items)",
        "- section items[1].items[0]: power min_pct must not be above max_pct",
      ].join("\n"),
    );
    expect(port.writes).toEqual([]);
  });

  it("refuses an empty or overlong name", async () => {
    const { tools, port } = setup();
    expect(errorText(await tools.create_ride_plan({ name: "  ", definition: RECOVERY_SPIN.definition }))).toBe(
      'create_ride_plan failed: name must be 1 to 80 characters, got "  ".',
    );
    expect(errorText(await tools.create_ride_plan({ name: "x".repeat(81), definition: RECOVERY_SPIN.definition }))).toMatch(
      /^create_ride_plan failed: name must be 1 to 80 characters/,
    );
    expect(port.writes).toEqual([]);
  });

  it("says FTP is not set and shows % ranges only when there is no FTP", async () => {
    const { tools } = setup({ ftp_w: null, source: null });
    const plan = await createZone4(tools);
    expect(plan).toMatchObject({ ftp_w: null, ftp_source: null, ftp_note: "FTP is not set: targets are shown as % FTP only, without watts." });
    expect(plan.items[5].items[0].target).toEqual({
      zone: 4,
      zone_name: "Threshold",
      pct_ftp: "91% up to 106% FTP",
      watts: null,
      min_w: null,
      max_w: null,
    });
  });
});

describe("get_ride_plan", () => {
  it("computes watts from the FTP on every read: 293 W and 300 W give different watts on the same plan", async () => {
    const { tools, port } = setup({ ftp_w: 293, source: "manual" });
    const { plan_id } = await createZone4(tools);
    const at293 = body(await tools.get_ride_plan({ plan_id }));
    port.ftp = { ftp_w: 300, source: "peloton_test" };
    const at300 = body(await tools.get_ride_plan({ plan_id }));
    expect(at293.items[5].items[0].target.watts).toBe("267–310 W");
    expect(at300.items[5].items[0].target.watts).toBe("273–317 W");
    expect(at300).toMatchObject({ ftp_w: 300, ftp_source: "peloton_test", version: 1 });
    // Only the watts differ; nothing was stored.
    expect(at300.items[5].items[0].power).toEqual(at293.items[5].items[0].power);
    expect(port.writes).toEqual(["create create"]);
  });

  it("reads an older version", async () => {
    const { tools } = setup();
    const { plan_id } = await createZone4(tools);
    body(await tools.rename_ride_plan({ plan_id, name: "Threshold day" }));
    expect(body(await tools.get_ride_plan({ plan_id })).name).toBe("Threshold day");
    expect(body(await tools.get_ride_plan({ plan_id, version: 1 }))).toMatchObject({ name: "Zone 4 intervals", version: 1 });
    expect(errorText(await tools.get_ride_plan({ plan_id, version: 9 }))).toBe(`Ride plan ${plan_id} has no version 9`);
    expect(errorText(await tools.get_ride_plan({ plan_id, version: 0 }))).toBe(
      "get_ride_plan failed: version must be an integer of at least 1, got 0.",
    );
  });

  it("rejects a malformed id and reports a missing plan", async () => {
    const { tools } = setup();
    expect(errorText(await tools.get_ride_plan({ plan_id: "Zone 4" }))).toBe(
      'get_ride_plan failed: expected a UUID for plan_id, got "Zone 4".',
    );
    expect(errorText(await tools.get_ride_plan({ plan_id: MISSING }))).toBe(`Ride plan ${MISSING} not found`);
    expect(errorText(await tools.get_ride_plan({ plan_id: MISSING, version: 2 }))).toBe(`Ride plan ${MISSING} not found`);
  });

  it("a stored definition that is not a valid plan is a tool error naming the plan and version", async () => {
    const { tools, port } = setup();
    const saved = await port.createRidePlan({ name: "Broken", definition: { format: 1, items: [{ type: "section" }] }, change: "create" });
    const r = await tools.get_ride_plan({ plan_id: saved.planId });
    expect(errorText(r)).toMatch(
      new RegExp(`^get_ride_plan failed: ride plan ${saved.planId} version 1 is stored in a form that is not a valid ride plan: `),
    );
    const { plans } = body(await tools.list_ride_plans({}));
    expect(plans[0]).toMatchObject({ plan_id: saved.planId, total_s: null, error: expect.stringContaining("version 1") });
  });
});

describe("edit_ride_plan and restore_ride_plan_version", () => {
  it("one edit sets every rest of the zone 4 ride to 90 s (57:00), one restore brings back 1:00:00", async () => {
    const { tools, port } = setup();
    const created = await createZone4(tools);
    const rest = created.items[5].items[1];
    expect(rest).toMatchObject({ name: "Rest", duration_s: 120 });

    const edited = body(
      await tools.edit_ride_plan({ plan_id: created.plan_id, ops: [{ op: "update", id: rest.id, set: { duration_s: 90 } }], expected_version: 1 }),
    );
    expect(edited).toMatchObject({ saved: true, version: 2, change: "edit", total_s: 3420, total_time: "57:00" });
    expect(edited.items[5].items[1]).toMatchObject({ id: rest.id, duration_s: 90 });

    const restored = body(await tools.restore_ride_plan_version({ plan_id: created.plan_id }));
    expect(restored).toMatchObject({ saved: true, version: 3, change: "restore v1", total_s: 3600, total_time: "1:00:00" });
    expect(restored.items).toEqual(created.items);

    const { versions } = body(await tools.list_ride_plan_versions({ plan_id: created.plan_id }));
    expect(versions.map((v: { version: number; change: string; total_time: string }) => [v.version, v.change, v.total_time])).toEqual([
      [3, "restore v1", "1:00:00"],
      [2, "edit", "57:00"],
      [1, "create", "1:00:00"],
    ]);
    expect(port.writes).toEqual(["create create", "add edit", "add restore v1"]);
  });

  it("a dry run shows the edited plan and the version it would be, and saves nothing", async () => {
    const { tools, port } = setup();
    const created = await createZone4(tools);
    const rest = created.items[5].items[1];
    const preview = body(
      await tools.edit_ride_plan({ plan_id: created.plan_id, ops: [{ op: "update", id: rest.id, set: { duration_s: 90 } }], dry_run: true }),
    );
    expect(preview).toMatchObject({ saved: false, version: 2, change: "edit", total_s: 3420, created_at: null });
    expect(port.writes).toEqual(["create create"]);
    expect(body(await tools.get_ride_plan({ plan_id: created.plan_id }))).toMatchObject({ version: 1, total_s: 3600 });
  });

  it("an invalid op saves nothing and names the id", async () => {
    const { tools, port } = setup();
    const created = await createZone4(tools);
    const effort = created.items[5].items[0];
    const ops: EditOp[] = [
      { op: "update", id: "s_nope", set: { duration_s: 90 } },
      { op: "update", id: effort.id, set: { count: 3 } },
    ];
    expect(errorText(await tools.edit_ride_plan({ plan_id: created.plan_id, ops }))).toBe(
      [
        "edit_ride_plan failed: the edit is not valid, so nothing was saved (2 problems):",
        "- ops[0]: no section or repeat with id s_nope",
        `- ops[1]: section ${effort.id}: count applies only to repeats`,
      ].join("\n"),
    );
    // Ops that apply but leave an invalid plan: the validator names the id.
    const r = await tools.edit_ride_plan({ plan_id: created.plan_id, ops: [{ op: "update", id: effort.id, set: { duration_s: -5 } }] });
    expect(errorText(r)).toBe(
      [
        "edit_ride_plan failed: the edit is not valid, so nothing was saved (1 problem):",
        `- section ${effort.id}: duration_s must be at least 1`,
      ].join("\n"),
    );
    expect(port.writes).toEqual(["create create"]);
    expect(body(await tools.list_ride_plan_versions({ plan_id: created.plan_id })).versions).toHaveLength(1);
  });

  it("refuses an empty op list", async () => {
    const { tools } = setup();
    const { plan_id } = await createZone4(tools);
    expect(errorText(await tools.edit_ride_plan({ plan_id, ops: [] }))).toBe("edit_ride_plan failed: ops must hold at least one op.");
  });

  it("a stale expected_version is a conflict naming the current version, and saves nothing", async () => {
    const { tools, port } = setup();
    const created = await createZone4(tools);
    const rest = created.items[5].items[1];
    body(await tools.rename_ride_plan({ plan_id: created.plan_id, name: "Renamed" }));
    const r = await tools.edit_ride_plan({
      plan_id: created.plan_id,
      ops: [{ op: "update", id: rest.id, set: { duration_s: 90 } }],
      expected_version: 1,
    });
    expect(errorText(r)).toBe(
      `edit_ride_plan failed: Ride plan ${created.plan_id} is at version 2, not 1: it changed since it was read. Read version 2 and apply the change to it.`,
    );
    expect(port.writes).toEqual(["create create", "add rename"]);
  });

  it("a conflict from storage (another save landed first) becomes a tool error naming the current version", async () => {
    const { tools, port } = setup();
    const created = await createZone4(tools);
    const rest = created.items[5].items[1];
    // Another writer saves between the tool's read and its write.
    const add = port.addRidePlanVersion;
    port.addRidePlanVersion = async (input) => {
      port.addRidePlanVersion = add;
      await add({ ...input, change: "elsewhere" });
      return add(input);
    };
    const r = await tools.edit_ride_plan({ plan_id: created.plan_id, ops: [{ op: "update", id: rest.id, set: { duration_s: 90 } }] });
    expect(errorText(r)).toBe(
      `edit_ride_plan failed: Ride plan ${created.plan_id} is at version 2, not 1: it changed since it was read. Read version 2 and apply the change to it.`,
    );
  });

  it("restore refuses a plan with one version, and a version that is not below the current one", async () => {
    const { tools } = setup();
    const { plan_id } = await createZone4(tools);
    expect(errorText(await tools.restore_ride_plan_version({ plan_id }))).toBe(
      `restore_ride_plan_version failed: ride plan ${plan_id} has only one version, so there is nothing to restore.`,
    );
    body(await tools.rename_ride_plan({ plan_id, name: "Two" }));
    expect(errorText(await tools.restore_ride_plan_version({ plan_id, version: 2 }))).toBe(
      "restore_ride_plan_version failed: version must be below the current version 2, got 2.",
    );
    expect(body(await tools.restore_ride_plan_version({ plan_id, version: 1 }))).toMatchObject({
      name: "Zone 4 intervals",
      version: 3,
      change: "restore v1",
    });
  });
});

describe("copy, rename and delete", () => {
  it("copy makes a new plan from a version, keeping the ids; default name '<name> (copy)'", async () => {
    const { tools } = setup();
    const created = await createZone4(tools);
    body(await tools.rename_ride_plan({ plan_id: created.plan_id, name: "Threshold" }));
    const copy = body(await tools.copy_ride_plan({ plan_id: created.plan_id, version: 1 }));
    expect(copy).toMatchObject({ saved: true, version: 1, name: "Zone 4 intervals (copy)", change: `copy of ${created.plan_id} v1` });
    expect(copy.plan_id).not.toBe(created.plan_id);
    expect(copy.items).toEqual(created.items);
    const named = body(await tools.copy_ride_plan({ plan_id: created.plan_id, name: "Mine" }));
    expect(named).toMatchObject({ name: "Mine", change: `copy of ${created.plan_id} v2` });
    expect(body(await tools.list_ride_plans({})).plans).toHaveLength(3);
  });

  it("a failed FTP read fails a write before it saves, so a reported failure never hides a save", async () => {
    const { tools, port } = setup();
    const created = await createZone4(tools);
    body(await tools.rename_ride_plan({ plan_id: created.plan_id, name: "Two" }));
    port.getFtp = async () => {
      throw new Error("connection reset");
    };
    expect(errorText(await tools.copy_ride_plan({ plan_id: created.plan_id }))).toBe("copy_ride_plan failed: connection reset");
    expect(errorText(await tools.rename_ride_plan({ plan_id: created.plan_id, name: "Three" }))).toBe("rename_ride_plan failed: connection reset");
    expect(errorText(await tools.restore_ride_plan_version({ plan_id: created.plan_id }))).toBe(
      "restore_ride_plan_version failed: connection reset",
    );
    expect(port.writes).toEqual(["create create", "add rename"]);
  });

  it("copy shortens a long name so '(copy)' fits in 80 characters", async () => {
    const { tools } = setup();
    const { plan_id } = body(await tools.create_ride_plan({ name: "y".repeat(80), definition: RECOVERY_SPIN.definition }));
    const copy = body(await tools.copy_ride_plan({ plan_id }));
    expect(copy.name).toBe(`${"y".repeat(73)} (copy)`);
  });

  it("rename saves a new version with the same definition and the new name", async () => {
    const { tools } = setup();
    const created = await createZone4(tools);
    const renamed = body(await tools.rename_ride_plan({ plan_id: created.plan_id, name: "  Threshold Tuesday " }));
    expect(renamed).toMatchObject({ saved: true, version: 2, change: "rename", name: "Threshold Tuesday" });
    expect(renamed.items).toEqual(created.items);
    expect(errorText(await tools.rename_ride_plan({ plan_id: created.plan_id, name: "Threshold Tuesday" }))).toBe(
      `rename_ride_plan failed: ride plan ${created.plan_id} is already named "Threshold Tuesday", so nothing was saved.`,
    );
    const { plans } = body(await tools.list_ride_plans({}));
    expect(plans[0]).toMatchObject({ name: "Threshold Tuesday", version: 2, change: "rename", total_time: "1:00:00", step_count: 19 });
  });

  it("delete hides the plan from every tool and says the versions are kept", async () => {
    const { tools } = setup();
    const created = await createZone4(tools);
    body(await tools.rename_ride_plan({ plan_id: created.plan_id, name: "Gone soon" }));
    const reply = body(await tools.delete_ride_plan({ plan_id: created.plan_id }));
    expect(reply).toEqual({
      plan_id: created.plan_id,
      name: "Gone soon",
      deleted: true,
      versions_kept: 2,
      message: 'Ride plan "Gone soon" is deleted: it no longer appears in list_ride_plans, and its 2 versions are kept.',
    });
    expect(body(await tools.list_ride_plans({}))).toEqual({ plans: [] });
    const gone = `Ride plan ${created.plan_id} not found`;
    expect(errorText(await tools.get_ride_plan({ plan_id: created.plan_id }))).toBe(gone);
    expect(errorText(await tools.list_ride_plan_versions({ plan_id: created.plan_id }))).toBe(gone);
    expect(errorText(await tools.delete_ride_plan({ plan_id: created.plan_id }))).toBe(gone);
    expect(errorText(await tools.edit_ride_plan({ plan_id: created.plan_id, ops: [{ op: "remove", id: "s_000001" }] }))).toBe(gone);
    expect(errorText(await tools.copy_ride_plan({ plan_id: created.plan_id }))).toBe(gone);
    expect(errorText(await tools.rename_ride_plan({ plan_id: created.plan_id, name: "Back" }))).toBe(gone);
    expect(errorText(await tools.restore_ride_plan_version({ plan_id: created.plan_id }))).toBe(gone);
  });
});
