-- 027_memory_2_5_b.sql
-- StoneHead memory 2.5, after the Phase A benchmark: a stricter match floor, a log of matched
-- words, fact sources for the segment writer and the nightly dream pass, and the dream pass's own
-- bookkeeping. Runs after 026. Needs no extensions. Safe to run again.
-- Tests: supabase/tests/026 (runs every migration in order, in PGlite).
--
-- Changes
--   memory_retrievals.matched_words   the words that made a summary match, for diagnosing bad picks
--   match_memories()                  new floor: 2 distinct matched words, or 1 word found in only
--                                     one of the user's other summaries; more chat filler skipped
--   user_facts.source                 chat (segment writer), explicit, dream, backfill, page
--   user_facts.dream_run_id           the dream run that wrote this row
--   user_facts.retired_by_run         the dream run that retired this row with no successor
--   users.last_dreamed_at             how far the nightly dream pass has read for this user
--   dream_runs                        one row per dream pass: as-of date, counts, status
--   upsert_fact()                     takes a source, a said_at and a run; the dream pass and the
--                                     backfill can never change a pinned or explicit fact, or
--                                     replace a newer value with an older one
--   retire_fact()                     closes a fact with no new value (contradicted, merged away)
--   users_to_dream()                  users with new summaries since their last dream


-- 1. The log keeps what matched ------------------------------------------------------------------

alter table public.memory_retrievals
  add column if not exists matched_words text[];


-- 2. Fact sources, dream runs ---------------------------------------------------------------------

alter table public.users
  add column if not exists last_dreamed_at timestamptz;

create table if not exists public.dream_runs (
  id             uuid primary key default gen_random_uuid(),
  user_id        uuid not null references public.users(id) on delete cascade,
  mode           text not null default 'nightly' check (mode in ('nightly', 'backfill', 'manual')),
  as_of          timestamptz not null,
  status         text not null default 'running' check (status in ('running', 'done', 'failed', 'empty')),
  segments_read  integer not null default 0,
  facts_set      integer not null default 0,
  facts_retired  integer not null default 0,
  facts_refused  integer not null default 0,   -- proposed but blocked: filter, lock, no source, bad key
  created_at     timestamptz not null default now(),
  finished_at    timestamptz
);
create index if not exists idx_dream_runs_user on public.dream_runs (user_id, created_at);

alter table public.user_facts
  add column if not exists source text not null default 'chat',
  add column if not exists dream_run_id   uuid references public.dream_runs(id) on delete set null,
  add column if not exists retired_by_run uuid references public.dream_runs(id) on delete set null;

do $$ begin
  alter table public.user_facts
    add constraint user_facts_source_check
    check (source in ('chat', 'explicit', 'dream', 'backfill', 'page'));
exception when duplicate_object then null; end $$;

create index if not exists idx_user_facts_dream_run  on public.user_facts (dream_run_id);
create index if not exists idx_user_facts_retired_by on public.user_facts (retired_by_run);

alter table public.dream_runs enable row level security;
-- No policies: service role only, like memory_retrievals.
revoke all on public.dream_runs from anon, authenticated;


-- 3. Retrieval: a stricter floor ------------------------------------------------------------------
-- The Phase A benchmark: a "relevant" match fired on 80 of 94 turns, often the wrong one. One
-- ordinary shared word ("idea", "project", "remember") was enough, because the floor was "as strong
-- as one word found in a fifth of the user's summaries".
-- Now a summary matches only with 2 distinct matched words, or 1 word that appears in only one of
-- the user's other summaries (truly rare: a pet's name, a strain). Words are counted across the
-- user's OTHER threads' summaries, the same set that can be picked. The relative rule stays: at
-- least half the best match. Memory questions and chat filler ("remember that idea i mentioned")
-- are skipped, so they match nothing and only the continuity summary goes in.
-- The signature changed (p_floor_share became p_min_words), so the old function is dropped.

drop function if exists public.match_memories(uuid, uuid, text, integer, real, real, real);

create or replace function public.match_memories(
  p_user      uuid,
  p_thread    uuid,                  -- the current thread; its own summaries are skipped
  p_message   text,
  p_pick      integer default 3,
  p_common    real    default 0.5,   -- drop words in more than this share of the user's summaries
  p_min_words integer default 2,     -- distinct matched words needed, unless one word is unique
  p_relative  real    default 0.5)   -- and at least this fraction of the best match
returns table (id uuid, thread_id uuid, summary text, frame_tag text, tab text, created_at timestamptz,
               matched_words text[], text_score real, recency real, score real)
language sql stable
set search_path = public
as $$
  with mine as (
    select sm.id, sm.thread_id, sm.summary, sm.frame_tag, sm.tab, sm.created_at, sm.last_used_at, sm.fts
      from session_memories sm
     where sm.user_id = p_user
       and (p_thread is null or sm.thread_id <> p_thread)
  ),
  total as (
    select count(*)::float8 as docs from mine
  ),
  filler as (
    -- words that say nothing about the topic; Postgres stems them, so the list stays plain
    select unnest(tsvector_to_array(to_tsvector('english',
      'go going get got make take want need know think like feel look say tell thing things stuff '
      'really still also maybe today tonight yesterday tomorrow lol lmao yeah yes ok okay hey thanks '
      'good bad new time way lot much many even back well right sure try use help start keep let come '
      'see one kind kinda pretty little bit anything something everything could would might gonna '
      'wanna gotta hmm idk honestly actually random thought thoughts idea ideas project projects '
      'remember remembered recall mention mentioned earlier before while ago again last week'))) as word
  ),
  words as (
    -- each distinct word of the message as an exact one-word query (quoted, so no syntax errors)
    select w as word,
           ('''' || replace(replace(w, '\', '\\'), '''', '''''') || '''')::tsquery as wq
      from unnest(tsvector_to_array(to_tsvector('english', coalesce(p_message, '')))) as w
     where w !~ '^[0-9]+([.,][0-9]+)?$'
       and w not in (select word from filler)
  ),
  weighted as (
    select x.word, x.wq, x.ndoc, ln(1 + total.docs / x.ndoc) as idf
      from (select words.word, words.wq,
                   (select count(*) from mine where mine.fts @@ words.wq)::float8 as ndoc
              from words) x, total
     where x.ndoc > 0
       and x.ndoc <= greatest(2, p_common * total.docs)
  ),
  hits as (
    select mine.id,
           sum(w.idf)                                  as text_score,
           count(*)                                    as n_words,
           min(w.ndoc)                                 as rarest,
           array_agg(w.word order by w.idf desc)       as matched_words
      from mine
      join weighted w on mine.fts @@ w.wq
     group by mine.id
  ),
  strong as (
    select hits.*
      from hits
     where (hits.n_words >= p_min_words or hits.rarest = 1)
  ),
  floored as (
    select strong.*
      from strong
     where strong.text_score >= p_relative * (select max(s.text_score) from strong s)
  ),
  scored as (
    select mine.*, floored.text_score, floored.matched_words,
           (1 / (1 + power(greatest(extract(epoch from now() - coalesce(mine.last_used_at, mine.created_at)), 0)
                           / 604800.0, 0.81)))::float8 as recency
      from floored
      join mine on mine.id = floored.id
  ),
  best_per_thread as (
    select distinct on (scored.thread_id) scored.*, scored.text_score + ln(scored.recency) as score
      from scored
     order by scored.thread_id, scored.text_score + ln(scored.recency) desc
  )
  select b.id, b.thread_id, b.summary, b.frame_tag, b.tab, b.created_at, b.matched_words,
         b.text_score::real, b.recency::real, b.score::real
    from best_per_thread b
   order by b.score desc
   limit p_pick;
$$;


-- 4. Writing a fact, with a source ------------------------------------------------------------------
-- As in 026, plus:
--   p_source   chat (the segment writer), explicit, dream, backfill, page
--   p_said_at  when it was said (the backfill passes the summary's date; the dream pass its as-of)
--   p_run      the dream run writing it
-- The dream pass and the backfill never touch a pinned or explicit fact, and never replace a value
-- with one said earlier. Both return null when they change nothing.
-- The signature changed, so 026's version is dropped.

drop function if exists public.upsert_fact(uuid, text, text, boolean, uuid);

create or replace function public.upsert_fact(
  p_user     uuid,
  p_key      text,
  p_value    text,
  p_explicit boolean     default false,
  p_thread   uuid        default null,
  p_source   text        default 'chat',
  p_said_at  timestamptz default null,
  p_run      uuid        default null)
returns uuid
language plpgsql
set search_path = public
as $$
declare
  v_old  user_facts;
  v_new  uuid;
  v_at   timestamptz := coalesce(p_said_at, now());
  v_auto boolean     := p_source in ('dream', 'backfill');
begin
  if p_thread is not null and not exists
     (select 1 from threads where id = p_thread and user_id = p_user) then
    raise exception 'upsert_fact: thread % does not belong to user %', p_thread, p_user;
  end if;
  if p_run is not null and not exists
     (select 1 from dream_runs where id = p_run and user_id = p_user) then
    raise exception 'upsert_fact: run % does not belong to user %', p_run, p_user;
  end if;

  -- One writer per (user, key) at a time.
  perform pg_advisory_xact_lock(hashtextextended(p_user::text || '/' || p_key, 0));

  select * into v_old
    from user_facts
   where user_id = p_user and fact_key = p_key and superseded_at is null;

  if v_old.id is not null and v_auto and (v_old.pinned or v_old.explicit) then
    return null;   -- the dream pass and the backfill never touch what the user set
  end if;
  if v_old.id is not null and v_auto and v_at < v_old.said_at then
    return null;   -- never replace a value with one said earlier
  end if;

  if v_old.id is not null and lower(btrim(v_old.value)) = lower(btrim(p_value)) then
    update user_facts
       set said_at = greatest(said_at, v_at), explicit = v_old.explicit or p_explicit
     where id = v_old.id;
    return v_old.id;
  end if;

  if v_old.id is not null then
    update user_facts set superseded_at = now() where id = v_old.id;
  end if;

  insert into user_facts (user_id, fact_key, value, explicit, pinned, source_thread_id,
                          said_at, source, dream_run_id)
  values (p_user, p_key, btrim(p_value),
          p_explicit or coalesce(v_old.explicit, false),
          coalesce(v_old.pinned, false),
          p_thread, v_at, coalesce(p_source, 'chat'), p_run)
  returning id into v_new;

  if v_old.id is not null then
    update user_facts set superseded_by = v_new where id = v_old.id;
  end if;
  return v_new;
end;
$$;

-- Closes the current value of a key with no successor: a later segment contradicts it and gives
-- no new value, or a duplicate key was merged into another. The row stays, as history.
-- The dream pass and the backfill can't retire a pinned or explicit fact. Returns true if it did.
create or replace function public.retire_fact(
  p_user   uuid,
  p_key    text,
  p_source text default 'dream',
  p_run    uuid default null)
returns boolean
language plpgsql
set search_path = public
as $$
declare
  v_old user_facts;
begin
  perform pg_advisory_xact_lock(hashtextextended(p_user::text || '/' || p_key, 0));
  select * into v_old
    from user_facts
   where user_id = p_user and fact_key = p_key and superseded_at is null;
  if v_old.id is null then
    return false;
  end if;
  if p_source in ('dream', 'backfill') and (v_old.pinned or v_old.explicit) then
    return false;
  end if;
  update user_facts
     set superseded_at = now(), retired_by_run = p_run
   where id = v_old.id;
  return true;
end;
$$;


-- 5. Who to dream for -------------------------------------------------------------------------------
-- Users with a summary written since their last dream. A user never dreamed for counts only the
-- last p_window, so the first night after deploy doesn't read everyone's whole history.

create or replace function public.users_to_dream(
  p_window interval default '7 days',
  p_limit  integer  default 200)
returns table (user_id uuid, new_summaries integer, since timestamptz)
language sql stable
set search_path = public
as $$
  select u.id, count(sm.id)::integer, coalesce(u.last_dreamed_at, now() - p_window)
    from users u
    join session_memories sm
      on sm.user_id = u.id
     and sm.created_at > coalesce(u.last_dreamed_at, now() - p_window)
   group by u.id, u.last_dreamed_at
   order by min(sm.created_at)
   limit p_limit;
$$;


-- 6. Function grants: service role only -------------------------------------------------------------

revoke all on function public.match_memories(uuid, uuid, text, integer, real, integer, real)
  from public, anon, authenticated;
revoke all on function public.upsert_fact(uuid, text, text, boolean, uuid, text, timestamptz, uuid)
  from public, anon, authenticated;
revoke all on function public.retire_fact(uuid, text, text, uuid)       from public, anon, authenticated;
revoke all on function public.users_to_dream(interval, integer)         from public, anon, authenticated;
grant execute on function public.match_memories(uuid, uuid, text, integer, real, integer, real) to service_role;
grant execute on function public.upsert_fact(uuid, text, text, boolean, uuid, text, timestamptz, uuid) to service_role;
grant execute on function public.retire_fact(uuid, text, text, uuid)    to service_role;
grant execute on function public.users_to_dream(interval, integer)      to service_role;
