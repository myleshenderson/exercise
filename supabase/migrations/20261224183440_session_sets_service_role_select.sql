-- The sync's daily training load (src/sync/store.ts listStrengthSessions) embeds
-- session_sets(id) since AI-898, to leave set-less ride sessions out of the fixed
-- strength TSS. The sync runs as service_role, which 0001_init granted nothing on
-- the strength tables, so the recompute failed with 42501 (AI-906, as AI-642 did
-- for sessions in 20261111195714).
grant select on public.session_sets to service_role;

notify pgrst, 'reload schema';
