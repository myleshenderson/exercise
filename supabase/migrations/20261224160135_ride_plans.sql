-- AI-894 (epic AI-892): ride plans with full, immutable version history.
--
-- ride_plans          one row per plan. Soft delete (deleted_at) is the only
--                     update: authenticated may update that column alone, and
--                     there is no delete policy or grant.
-- ride_plan_versions  append-only: every create, edit, rename or restore inserts
--                     a new (plan_id, version) row. select and insert only, and
--                     a trigger refuses update and delete for every role,
--                     table owner and service_role included.
-- ride_plan_heads     the latest version of each plan that is not deleted.
--
-- `definition` is opaque JSON here; its format and validation belong to
-- src/ridePlans/ (AI-893). The DataLayer (src/data/supabase.ts) inserts the plan,
-- then version 1, with no RPC: a failure between the two leaves a plan with no
-- version, which ride_plan_heads cannot show.
--
-- Both tables postdate 0002's blanket grant (which only covered tables that
-- existed when it ran; see 0009), so they get explicit grants. The revokes undo
-- any default privileges a role might otherwise get on new tables in public.

create table ride_plans (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null default auth.uid() references auth.users (id),
  created_at timestamptz not null default now(),
  deleted_at timestamptz null
);

alter table ride_plans enable row level security;

revoke all on ride_plans from public, anon, authenticated;
grant select, insert, update (deleted_at) on ride_plans to authenticated;

create policy "own_select" on ride_plans for select using (user_id = auth.uid());
create policy "own_insert" on ride_plans for insert with check (user_id = auth.uid());
create policy "own_update" on ride_plans for update
  using (user_id = auth.uid())
  with check (user_id = auth.uid());
-- No delete policy: a plan is soft-deleted, never removed.

create table ride_plan_versions (
  id uuid primary key default gen_random_uuid(),
  plan_id uuid not null references ride_plans (id),
  user_id uuid not null default auth.uid(),
  version integer not null check (version >= 1),
  name text not null check (char_length(name) between 1 and 80),
  definition jsonb not null,
  change text not null,
  created_at timestamptz not null default now(),
  unique (plan_id, version)
);

alter table ride_plan_versions enable row level security;

revoke all on ride_plan_versions from public, anon, authenticated;
grant select, insert on ride_plan_versions to authenticated;

create policy "own_select" on ride_plan_versions for select using (user_id = auth.uid());
create policy "own_insert" on ride_plan_versions for insert
  with check (
    user_id = auth.uid()
    and exists (select 1 from ride_plans p where p.id = plan_id and p.user_id = auth.uid())
  );
-- No update or delete policy.

-- Immutable for anyone: grants and RLS do not bind the table owner or roles
-- that bypass RLS, so a trigger refuses every update and delete, and truncate.
create function ride_plan_versions_immutable()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  raise exception 'ride_plan_versions rows are immutable (% refused)', tg_op
    using errcode = 'insufficient_privilege';
end;
$$;

revoke all on function ride_plan_versions_immutable() from public, anon, authenticated;

create trigger ride_plan_versions_no_update_delete
  before update or delete on ride_plan_versions
  for each row execute function ride_plan_versions_immutable();

create trigger ride_plan_versions_no_truncate
  before truncate on ride_plan_versions
  for each statement execute function ride_plan_versions_immutable();

-- Each live plan's latest version. security_invoker makes the caller's RLS on
-- both tables apply, so a user sees only their own plans.
create view ride_plan_heads with (security_invoker = true) as
  select distinct on (v.plan_id)
    v.plan_id,
    v.version,
    v.name,
    v.definition,
    v.change,
    v.created_at,
    p.created_at as plan_created_at
  from ride_plan_versions v
  join ride_plans p on p.id = v.plan_id
  where p.deleted_at is null
  order by v.plan_id, v.version desc;

revoke all on ride_plan_heads from public, anon, authenticated;
grant select on ride_plan_heads to authenticated;

notify pgrst, 'reload schema';
