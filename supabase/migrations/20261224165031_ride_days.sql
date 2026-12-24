-- AI-898 (epic AI-892): ride days. A workout day can carry a ride plan, and
-- running that ride completes the day, so a program can mix strength days and
-- ride days.
--
-- workout_days.ride_plan_id   the ride this day runs (null: a strength day).
-- sessions.ride_plan_id       the ride a session completed, with
-- sessions.ride_plan_version  the immutable version that was ridden. Both or
--                             neither (sessions_ride_plan_pair).
-- sessions.completed_at       when the ride was finished. A session with
--                             completed_at set counts as done even with no
--                             session_sets row.
--
-- Every new column is nullable with no default: no existing row changes. The
-- columns are covered by 0002's table-wide grants on workout_days and sessions
-- (and 20261111195714's select for service_role), so no new grant is needed.
-- ride_plans rows are never deleted (soft delete only, no delete grant), so the
-- foreign keys need no on-delete action.

alter table workout_days
  add column ride_plan_id uuid null references ride_plans (id);

alter table sessions
  add column ride_plan_id uuid null references ride_plans (id),
  add column ride_plan_version integer null,
  add column completed_at timestamptz null,
  add constraint sessions_ride_plan_pair check ((ride_plan_id is null) = (ride_plan_version is null));

-- One ride session per day and date, so two concurrent completeRideSession
-- calls cannot both insert one (the loser gets 23505 and reads the winner
-- back). No existing row can violate it: ride_plan_id was added just above,
-- so every existing row has it null and falls outside the index.
create unique index sessions_one_ride_per_day_date on sessions (workout_day_id, performed_on)
  where ride_plan_id is not null and workout_day_id is not null;

-- RLS, following 0003_harden_child_rls.sql: a non-null ride_plan_id must name a
-- ride plan the caller owns. Every existing condition is kept: workout_days'
-- policies are 0001's (user_id = auth.uid()); sessions' are 0003's.

drop policy "own_insert" on workout_days;
create policy "own_insert" on workout_days for insert
  with check (
    user_id = auth.uid()
    and (
      ride_plan_id is null
      or exists (select 1 from ride_plans rp where rp.id = ride_plan_id and rp.user_id = auth.uid())
    )
  );

drop policy "own_update" on workout_days;
create policy "own_update" on workout_days for update
  using (user_id = auth.uid())
  with check (
    user_id = auth.uid()
    and (
      ride_plan_id is null
      or exists (select 1 from ride_plans rp where rp.id = ride_plan_id and rp.user_id = auth.uid())
    )
  );

drop policy "own_insert" on sessions;
create policy "own_insert" on sessions for insert
  with check (
    user_id = auth.uid()
    and (
      workout_day_id is null
      or exists (select 1 from workout_days wd where wd.id = workout_day_id and wd.user_id = auth.uid())
    )
    and (
      ride_plan_id is null
      or exists (select 1 from ride_plans rp where rp.id = ride_plan_id and rp.user_id = auth.uid())
    )
  );

drop policy "own_update" on sessions;
create policy "own_update" on sessions for update
  using (user_id = auth.uid())
  with check (
    user_id = auth.uid()
    and (
      workout_day_id is null
      or exists (select 1 from workout_days wd where wd.id = workout_day_id and wd.user_id = auth.uid())
    )
    and (
      ride_plan_id is null
      or exists (select 1 from ride_plans rp where rp.id = ride_plan_id and rp.user_id = auth.uid())
    )
  );

-- get_day_templates: every column of 20260906180100_day_sequencing.sql's
-- definition, plus ride_plan_id. A day is done when a session for it has at
-- least one session_sets row, or has completed_at set (a finished ride).
-- create or replace cannot change the OUT-parameter list, so drop it first.
drop function if exists public.get_day_templates();

create or replace function public.get_day_templates()
returns table (
  workout_day_id uuid,
  workout_day_name text,
  workout_day_position int,
  program_id uuid,
  program_name text,
  program_position int,
  is_available boolean,
  exercise_id uuid,
  exercise_name text,
  exercise_cue text,
  exercise_position int,
  target_sets jsonb,
  uses_default_scheme boolean,
  default_sets int,
  default_rep_low int,
  default_rep_high int,
  ride_plan_id uuid
)
language sql
stable
security invoker
set search_path = public
as $$
  with day_done as (
    select distinct s.workout_day_id
    from sessions s
    where s.workout_day_id is not null
      and (
        s.completed_at is not null
        or exists (select 1 from session_sets ss where ss.session_id = s.id)
      )
  ),
  program_next as (
    select wd.program_id, min(wd.program_position) as next_position
    from workout_days wd
    left join day_done dd on dd.workout_day_id = wd.id
    where wd.program_id is not null and wd.deleted_at is null and dd.workout_day_id is null
    group by wd.program_id
  )
  select wd.id                                                 as workout_day_id,
         wd.name                                                as workout_day_name,
         wd.position                                            as workout_day_position,
         p.id                                                   as program_id,
         p.name                                                 as program_name,
         case when p.id is null then null else wd.program_position end as program_position,
         coalesce(p.id is null or wd.program_position = pn.next_position, false) as is_available,
         e.id                                                   as exercise_id,
         e.name                                                 as exercise_name,
         e.cue                                                  as exercise_cue,
         wde.position                                           as exercise_position,
         wde.target_sets                                        as target_sets,
         wde.target_sets is null                                as uses_default_scheme,
         e.default_sets                                         as default_sets,
         e.default_rep_low                                      as default_rep_low,
         e.default_rep_high                                     as default_rep_high,
         wd.ride_plan_id                                        as ride_plan_id
  from workout_days wd
  left join programs p on p.id = wd.program_id and p.deleted_at is null
  left join program_next pn on pn.program_id = p.id
  left join workout_day_exercises wde on wde.workout_day_id = wd.id
  left join exercises e on e.id = wde.exercise_id
  where wd.deleted_at is null
  order by wd.position, wde.position;
$$;

grant execute on function public.get_day_templates() to authenticated;
revoke execute on function public.get_day_templates() from public;

notify pgrst, 'reload schema';
