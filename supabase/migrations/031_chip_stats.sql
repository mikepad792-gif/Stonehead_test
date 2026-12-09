-- ============================================================
-- 031: suggestion chip counts
-- ============================================================
-- Anonymous daily counts for the chips on the empty chat screen (src/chipPool.js), so the
-- starter-question prompt that ships with the voice deploy has before-and-after numbers.
--
--   shown    a chip was on the empty screen when a new thread's first message went out. People
--            who leave without sending anything aren't counted.
--   picked   the first message was a tapped chip.
--   replied  the person sent another message in a thread a chip started (once per thread).
--
-- chip_stats has no user_id and no thread_id: one row per Pacific calendar day, tab and chip
-- text, the day the weekly drop uses. chat-send counts only texts that are in src/chipPool.js for
-- that tab, so junk can't make rows (lib/chipStats.js). Counts skip safety turns, like
-- bump_activity_day does.
--
-- The thread keeps which chip it started from (threads.started_chip) and whether the reply was
-- counted (threads.chip_replied). Those make each count happen once per thread, and they're
-- deleted with the thread. Clients can't write threads (021).
--
-- Writes go only through bump_chip(), service role only. The service role can read chip_stats;
-- nobody else can read it or write it directly.
--
-- Until this runs, chat-send reads threads without the two chip columns and skips chip counts,
-- logging a warning and trying again every 10 minutes; the chat itself is unaffected.
-- Safe to run again.

create table if not exists public.chip_stats (
  day     date not null,
  tab     text not null,
  chip    text not null,
  shown   int  not null default 0,
  picked  int  not null default 0,
  replied int  not null default 0,
  primary key (day, tab, chip)
);

alter table public.threads
  add column if not exists started_chip text,
  add column if not exists chip_replied boolean not null default false;

create or replace function public.bump_chip(p_tab text, p_chip text, p_field text)
returns void
language plpgsql
security definer
set search_path = public
as $$
begin
  if p_field is null or p_field not in ('shown', 'picked', 'replied') then
    raise exception 'bump_chip: unknown field %', p_field;
  end if;
  if p_tab is null or p_tab not in ('vibe', 'plant') then
    raise exception 'bump_chip: unknown tab %', p_tab;
  end if;
  if p_chip is null or length(p_chip) not between 1 and 200 then
    raise exception 'bump_chip: chip text must be 1 to 200 characters';
  end if;
  insert into chip_stats as s (day, tab, chip, shown, picked, replied)
  values ((now() at time zone 'America/Los_Angeles')::date, p_tab, p_chip,
          (p_field = 'shown')::int, (p_field = 'picked')::int, (p_field = 'replied')::int)
  on conflict (day, tab, chip) do update
    set shown   = s.shown   + excluded.shown,
        picked  = s.picked  + excluded.picked,
        replied = s.replied + excluded.replied;
end;
$$;

-- RLS on with no policies, and no direct writes even for the service role: bump_chip() runs as
-- its owner.
alter table public.chip_stats enable row level security;
revoke all on table public.chip_stats from public, anon, authenticated, service_role;
grant select on table public.chip_stats to service_role;

revoke all on function public.bump_chip(text, text, text) from public, anon, authenticated;
grant execute on function public.bump_chip(text, text, text) to service_role;

-- Check afterwards:
--
-- select column_name, data_type, column_default from information_schema.columns
--  where table_schema = 'public' and table_name = 'threads' and column_name in ('started_chip', 'chip_replied');
--
-- select r.rolname,
--        has_table_privilege(r.rolname, 'public.chip_stats', 'select') as can_read,
--        has_table_privilege(r.rolname, 'public.chip_stats', 'insert') as can_insert,
--        has_function_privilege(r.rolname, 'public.bump_chip(text, text, text)', 'execute') as can_bump
--   from (values ('anon'), ('authenticated'), ('service_role')) r(rolname);
--
-- What the chips did, by day:
--
-- select day, tab, chip, shown, picked, replied,
--        round(picked::numeric / nullif(shown, 0), 3)   as pick_rate,
--        round(replied::numeric / nullif(picked, 0), 3) as reply_rate
--   from public.chip_stats order by day desc, picked desc;
