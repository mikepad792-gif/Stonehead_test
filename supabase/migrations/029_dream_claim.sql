-- ============================================================
-- 029: memory 2.5, dream pass: one run at a time, refusals kept
-- ============================================================
-- From the first manual run on Stonehead_test (Dec 6, 20:43 UTC):
--   - user ba4975ad got two runs 0.8 seconds apart, both reading the same two segments. Both
--     invocations checked, then inserted. claim_dream_run() takes a row lock on the user, so the
--     second caller waits for the first and then sees its run.
--   - facts_refused counted refusals but not what or why. dream_runs.refused keeps them:
--     [{"key": "pets.karma", "reason": "advice_only"}, ...]
--
-- What blocks a new run: a run for the same user still 'running' that started in the last
-- 10 minutes. A FINISHED run doesn't block: it has moved users.last_dreamed_at, so a late
-- duplicate reads nothing new and ends 'empty' without a run row, and a run that FAILED left the
-- cursor where it was, so a retry is wanted. A run stuck 'running' for over 10 minutes (the
-- background function died) stops blocking.

alter table public.dream_runs
  add column if not exists refused jsonb not null default '[]'::jsonb;

create or replace function public.claim_dream_run(
  p_user     uuid,
  p_mode     text,
  p_as_of    timestamptz,
  p_segments integer,
  p_window   interval default interval '10 minutes')
returns uuid
language plpgsql
set search_path = public
as $$
declare
  v_id uuid;
begin
  -- Serializes claims for one user: a second caller blocks here until the first commits.
  perform 1 from users where id = p_user for update;
  if not found then
    return null;
  end if;
  if exists (select 1 from dream_runs
              where user_id = p_user
                and status = 'running'
                and created_at > now() - p_window) then
    return null;
  end if;
  insert into dream_runs (user_id, mode, as_of, segments_read)
  values (p_user, p_mode, p_as_of, p_segments)
  returning id into v_id;
  return v_id;
end;
$$;

revoke all on function public.claim_dream_run(uuid, text, timestamptz, integer, interval) from public, anon, authenticated;
grant execute on function public.claim_dream_run(uuid, text, timestamptz, integer, interval) to service_role;
