# Handoff (2026-12-24, unattended lead session, 15:53 to ~18:15 UTC)

## 1. State

- **main** green (test + migrate) at f483e6b (#135). Two migrations applied in production today:
  `20261224160135_ride_plans.sql` (16:24Z: `ride_plans`, append-only `ride_plan_versions` with an
  immutability trigger, `ride_plan_heads` view) and `20261224165031_ride_days.sql` (ride columns on
  `workout_days` / `sessions`, `get_day_templates` recreated with `ride_plan_id` and the "sets or
  completed_at" done rule, unique index one ride session per day and date).
- **Epic AI-892 (ride plans and a ride timer), from Myles's "Ride timer brief": all nine PRs merged.**
  #127 AI-893 format and domain logic (`src/ridePlans/`), #128 AI-894 storage on all three backends,
  #129 AI-896 timer engine and wake lock, #130 AI-897 library `/plans` and full-screen timer
  `/plans/:planId`, #131 AI-895 nine MCP tools, #132 AI-898 ride days (schema and DataLayer), #133
  AI-899 `set_day_ride_plan` and ride fields on the day and history tools, #134 AI-900 ride days on
  Home with the timer saving completion, #135 AI-904 ride-only sessions in `get_workout_history`.
  MCP: 43 tools. AI-901 (runner-filed) is a Duplicate of AI-898.
- Verified on main by subagents: all four brief rides created from text through the real MCP
  handlers (1:00:00 / 20:00 / 1:00:00 / 3:00:00); one edit sets the rests to 90 s (57:00) and one
  restore brings back 1:00:00; an FTP change moves the watts; dry runs and bad ops save nothing;
  the ride-day program flow (see the AI-892 comments for the final check).
- Out of scope (Myles): sound, and Peloton planned versus actual.

## 2. Questions for Myles

1. Owner check on the phone (needs the real device): open Activities → Ride plans after creating
   the zone 4 ride through the claude.ai connector; confirm the wake lock holds (no "Screen may
   sleep" note) and that the zone colours read well on the bike.
2. Grey-area change to review: Home's "today" is now the **local** date, not UTC (#134), so a strength
   session started in the evening lands on today's date and no longer on tomorrow's UTC date.
3. Still open from earlier sessions: AI-642 stream-size check, AI-862 Garmin refetch, Starkeep owner-run
   issues.

## 3. For the host

Remove the scratch worktrees under the session scratchpad: `wt-fix128`, `wt-stills130`, `wt-fix130`,
`wt-fix132`, `wt-verify-rides`, `wt-docs`, plus the earlier ones listed in the profile. The merged
`AI-893` to `AI-904` branches can be deleted.

## 4. Next session

Session checklist first. Then: read Myles's phone check; if the colours or layout need changes, file
them under AI-892. Possible next steps for the epic, none filed yet: planned versus actual (out of
scope until Myles says), a smooth-ramp shorthand, and editing on the phone (not wanted in v1).
