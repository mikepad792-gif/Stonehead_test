-- 026_memory_2_5.sql
-- StoneHead memory 2.5: segment summaries, facts, full-text retrieval, a retrieval log.
-- Draft from the Third thread, Oct 23 2026, checked against the current schema (001 to 025) for
-- v2.5 Phase A. Tests: supabase/tests/026 (runs on every migration before this one, in PGlite).
-- Needs no extensions. Safe to run again.
--
-- Changed from the draft:
--   - Backfill bounds only the FIRST summary of each thread. The 8-message writer checks, then
--     inserts, so a thread can hold two legacy summaries, and bounding both at message 1 broke
--     the one-per-segment unique index mid-migration.
--
-- Adds
--   threads.summarized_through   created_at of the last message any summary covers
--   session_memories             segment bounds, a full-text column, use tracking
--   user_facts                   one current value per (user, fact_key); replaced values kept
--   memory_retrievals            what was injected into which turn, and whether it got used
--   threads_to_summarize()       threads with a segment ready to summarize
--   open_segment()               the unsummarized messages of one thread
--   save_segment()               claims a segment and saves its summary in one transaction
--   upsert_fact()                writes a fact, replacing the current value for that key
--   match_memories()             full-text retrieval: rarity-weighted match and recency, one per thread
--
-- Deletion: every new row cascades from users(id) and threads(id), so delete_account() (016)
-- and thread deletion reach all of it with no changes.


-- 1. How far summaries reach in each thread ---------------------------------------------------

alter table public.threads
  add column if not exists summarized_through timestamptz;


-- 2. Session memories: segments, search, use ---------------------------------------------------

alter table public.session_memories
  add column if not exists segment_start timestamptz,
  add column if not exists segment_end   timestamptz,
  add column if not exists last_used_at  timestamptz,   -- refreshed only when a reply drew on it
  add column if not exists use_count     integer not null default 0,
  add column if not exists fts tsvector
    generated always as (to_tsvector('english', summary)) stored;

create index if not exists idx_session_memories_fts on public.session_memories using gin (fts);

-- Belt and braces under save_segment(): one summary per segment, whatever path writes it.
create unique index if not exists session_memories_one_per_segment
  on public.session_memories (thread_id, segment_start);

-- Existing summaries covered the first message_count messages of their thread.
update public.session_memories sm
   set segment_start = b.first_at,
       segment_end   = coalesce(b.nth_at, b.last_at)
  from (
    select sm2.id,
           min(m.created_at) as first_at,
           max(m.created_at) as last_at,
           (array_agg(m.created_at order by m.created_at))[greatest(sm2.message_count, 1)] as nth_at
      from public.session_memories sm2
      join public.messages m on m.thread_id = sm2.thread_id
     where sm2.segment_start is null
       -- one per thread: the earliest. A duplicate stays unbounded (null start is allowed twice).
       and sm2.id = (select sm3.id from public.session_memories sm3
                      where sm3.thread_id = sm2.thread_id
                      order by sm3.created_at, sm3.id limit 1)
       and not exists (select 1 from public.session_memories sm4
                        where sm4.thread_id = sm2.thread_id and sm4.segment_start is not null)
     group by sm2.id, sm2.message_count
  ) b
 where sm.id = b.id;

update public.threads t
   set summarized_through = s.through
  from (select thread_id, max(segment_end) as through
          from public.session_memories group by thread_id) s
 where t.id = s.thread_id
   and t.summarized_through is null;


-- 3. Facts ---------------------------------------------------------------------------------------

create table if not exists public.user_facts (
  id                uuid primary key default gen_random_uuid(),
  user_id           uuid not null references public.users(id) on delete cascade,
  fact_key          text not null check (fact_key ~ '^[a-z][a-z0-9_]*(\.[a-z0-9_]+)+$'),  -- grow.setup, pets.bud
  value             text not null check (length(value) between 1 and 300),
  explicit          boolean not null default false,   -- the user asked StoneHead to remember it (1.5x)
  pinned            boolean not null default false,   -- always in the facts block
  source_thread_id  uuid references public.threads(id) on delete cascade,  -- null when set on the memory page
  said_at           timestamptz not null default now(),
  superseded_at     timestamptz,                       -- null while current
  superseded_by     uuid references public.user_facts(id) on delete set null,
  last_used_at      timestamptz,
  created_at        timestamptz not null default now()
);

create unique index if not exists user_facts_one_current
  on public.user_facts (user_id, fact_key) where superseded_at is null;
create index if not exists idx_user_facts_user          on public.user_facts (user_id);
create index if not exists idx_user_facts_source_thread on public.user_facts (source_thread_id);
create index if not exists idx_user_facts_superseded_by on public.user_facts (superseded_by);


-- 4. The retrieval log ----------------------------------------------------------------------------
-- Two nullable foreign keys, not one shared memory_id, so deleting a summary or a fact deletes
-- its log rows too.

create table if not exists public.memory_retrievals (
  id           bigint generated always as identity primary key,
  user_id      uuid not null references public.users(id) on delete cascade,
  thread_id    uuid not null references public.threads(id) on delete cascade,   -- where it was injected
  turn_msg_id  uuid not null references public.messages(id) on delete cascade,  -- the user message it served
  summary_id   uuid references public.session_memories(id) on delete cascade,
  fact_id      uuid references public.user_facts(id) on delete cascade,
  rank         smallint not null,
  score        real,
  frame        text,
  injected_at  timestamptz not null default now(),
  used         boolean,                                   -- filled when the segment closes
  constraint memory_retrievals_one_target check (num_nonnulls(summary_id, fact_id) = 1)
);

create index if not exists idx_memory_retrievals_open    on public.memory_retrievals (thread_id) where used is null;
create index if not exists idx_memory_retrievals_user    on public.memory_retrievals (user_id, injected_at);
create index if not exists idx_memory_retrievals_turn    on public.memory_retrievals (turn_msg_id);
create index if not exists idx_memory_retrievals_summary on public.memory_retrievals (summary_id);
create index if not exists idx_memory_retrievals_fact    on public.memory_retrievals (fact_id);


-- 5. Row level security and grants ------------------------------------------------------------------
-- Same pattern as 016 and 021: everything goes through Netlify functions with the service role.

alter table public.user_facts        enable row level security;
alter table public.memory_retrievals enable row level security;

drop policy if exists "user_facts_select_own" on public.user_facts;
create policy "user_facts_select_own" on public.user_facts for select using (user_id = auth.uid());
-- memory_retrievals has no policies on purpose: service role only.

revoke insert, update, delete, truncate on public.user_facts from anon, authenticated;
revoke all on public.memory_retrievals from anon, authenticated;

-- 003 and 004 left client write policies on the memory tables, and 021 did not cover them.
-- In the build this was checked against, the app writes these tables only through Netlify
-- functions (memories-clear, memory-pin), so the policies are unused. The insert policy lets a
-- signed-in user put their own text into session_memories, where it gets injected into their
-- prompts with no exclusion filter. Confirm the memory page still deletes and pins through
-- functions, then close them like 021 did.
drop policy if exists "session_memories_insert_own" on public.session_memories;
drop policy if exists "session_memories_delete_own" on public.session_memories;
drop policy if exists "core_memories_update_own"    on public.core_memories;
drop policy if exists "core_memories_delete_own"    on public.core_memories;
revoke insert, update, delete, truncate on public.session_memories, public.core_memories from anon, authenticated;


-- 6. Finding segments to summarize -------------------------------------------------------------------
-- A segment ends when its thread has been quiet for p_quiet, or holds p_max_open unsummarized
-- messages. It needs at least 2 user turns.
--   Sweep (scheduled function, every 15 minutes):  threads_to_summarize()
--   After each message (chat-postwork-background):  threads_to_summarize(p_user => ..., p_exclude_thread => ...,
--                                                    p_quiet => '5 minutes')
-- Relies on threads.updated_at being set on each message, as chat-send does.

create or replace function public.threads_to_summarize(
  p_user           uuid     default null,
  p_exclude_thread uuid     default null,
  p_quiet          interval default '30 minutes',
  p_window         interval default '7 days',
  p_max_open       integer  default 40,
  p_limit          integer  default 50)
returns table (thread_id uuid, user_id uuid, open_messages integer, last_message_at timestamptz)
language sql stable
set search_path = public
as $$
  select t.id, t.user_id, s.n::integer, s.last_at
    from threads t
   cross join lateral (
     select count(*)                                 as n,
            count(*) filter (where m.role = 'user')  as user_turns,
            max(m.created_at)                        as last_at
       from messages m
      where m.thread_id = t.id
        and m.created_at > coalesce(t.summarized_through, '-infinity'::timestamptz)
   ) s
   where (p_user is null or t.user_id = p_user)
     and (p_exclude_thread is null or t.id <> p_exclude_thread)
     and t.updated_at > now() - p_window
     and s.user_turns >= 2
     and (s.last_at < now() - p_quiet or s.n >= p_max_open)
   order by s.last_at
   limit p_limit;
$$;

-- The unsummarized messages of one thread, oldest first, at most p_max (plus any messages that
-- share the last one's timestamp, so the pointer never splits a tie).
create or replace function public.open_segment(p_thread uuid, p_max integer default 40)
returns setof public.messages
language sql stable
set search_path = public
as $$
  with open_msgs as (
    select m.*
      from messages m
      join threads t on t.id = m.thread_id
     where m.thread_id = p_thread
       and m.created_at > coalesce(t.summarized_through, '-infinity'::timestamptz)
  ),
  cutoff as (
    select max(created_at) as at
      from (select created_at from open_msgs order by created_at limit p_max) x
  )
  select o.*
    from open_msgs o, cutoff
   where o.created_at <= cutoff.at
   order by o.created_at, (o.role = 'assistant'), o.id;
$$;


-- 7. Saving a segment ------------------------------------------------------------------------------
-- Claim and save in one transaction. If two writers summarize the same segment, the second
-- finds the pointer already past it and gets claimed = false: discard its summary.
-- Pass p_summary = null to close a segment without saving anything (too short after the
-- safety-turn drop, or rejected by the exclusion filter); otherwise the sweep retries it forever.
-- p_used: ids of the injected summaries (and facts) the replies actually drew on.

create or replace function public.save_segment(
  p_thread        uuid,
  p_first_msg     uuid,
  p_last_msg      uuid,
  p_summary       text,
  p_frame_tag     text    default 'routine',
  p_tab           text    default null,
  p_message_count integer default 0,
  p_used          uuid[]  default '{}')
returns jsonb
language plpgsql
set search_path = public
as $$
declare
  v_start timestamptz;
  v_end   timestamptz;
  v_user  uuid;
  v_tab   text;
  v_id    uuid;
begin
  select created_at into v_start from messages where id = p_first_msg and thread_id = p_thread;
  select created_at into v_end   from messages where id = p_last_msg  and thread_id = p_thread;
  if v_start is null or v_end is null or v_end < v_start then
    raise exception 'save_segment: % and % do not bound a segment of thread %', p_first_msg, p_last_msg, p_thread;
  end if;

  -- The claim: only one writer can move the pointer past v_start.
  update threads
     set summarized_through = v_end
   where id = p_thread
     and (summarized_through is null or summarized_through < v_start)
  returning user_id, tab into v_user, v_tab;
  if not found then
    return jsonb_build_object('claimed', false);
  end if;

  if p_summary is not null then
    insert into session_memories
           (user_id, thread_id, summary, frame_tag, tab, message_count, segment_start, segment_end)
    values (v_user, p_thread, p_summary, coalesce(p_frame_tag, 'routine'), coalesce(p_tab, v_tab),
            p_message_count, v_start, v_end)
    returning id into v_id;
  end if;

  -- Close this segment's log rows: used or not.
  update memory_retrievals r
     set used = coalesce(r.summary_id, r.fact_id) = any(coalesce(p_used, '{}'))
   where r.thread_id = p_thread
     and r.used is null
     and r.turn_msg_id in (select m.id from messages m
                            where m.thread_id = p_thread and m.created_at between v_start and v_end);

  -- Only what was used gets fresher. Being retrieved never refreshes anything.
  update session_memories sm
     set last_used_at = now(), use_count = sm.use_count + 1
   where sm.id = any(coalesce(p_used, '{}'))
     and sm.user_id = v_user
     and exists (select 1 from memory_retrievals r
                  where r.summary_id = sm.id and r.thread_id = p_thread and r.used);
  update user_facts f
     set last_used_at = now()
   where f.id = any(coalesce(p_used, '{}'))
     and f.user_id = v_user
     and f.superseded_at is null;

  return jsonb_build_object('claimed', true, 'memory_id', v_id,
                            'segment_start', v_start, 'segment_end', v_end);
end;
$$;


-- 8. Writing a fact ----------------------------------------------------------------------------------
-- Same value again: refreshes said_at. New value: the old row is marked superseded and kept
-- (the memory page can show it), the new row becomes current. Pinned and explicit carry over,
-- because they belong to the key, not the value. Run the exclusion filter in JS first.

create or replace function public.upsert_fact(
  p_user     uuid,
  p_key      text,
  p_value    text,
  p_explicit boolean default false,   -- asked to remember, or edited on the memory page
  p_thread   uuid    default null)    -- where it was said; null when set on the memory page
returns uuid
language plpgsql
set search_path = public
as $$
declare
  v_old user_facts;
  v_new uuid;
begin
  if p_thread is not null and not exists
     (select 1 from threads where id = p_thread and user_id = p_user) then
    raise exception 'upsert_fact: thread % does not belong to user %', p_thread, p_user;
  end if;

  -- One writer per (user, key) at a time.
  perform pg_advisory_xact_lock(hashtextextended(p_user::text || '/' || p_key, 0));

  select * into v_old
    from user_facts
   where user_id = p_user and fact_key = p_key and superseded_at is null;

  if v_old.id is not null and lower(btrim(v_old.value)) = lower(btrim(p_value)) then
    update user_facts
       set said_at = now(), explicit = v_old.explicit or p_explicit
     where id = v_old.id;
    return v_old.id;
  end if;

  if v_old.id is not null then
    update user_facts set superseded_at = now() where id = v_old.id;
  end if;

  insert into user_facts (user_id, fact_key, value, explicit, pinned, source_thread_id)
  values (p_user, p_key, btrim(p_value),
          p_explicit or coalesce(v_old.explicit, false),
          coalesce(v_old.pinned, false),
          p_thread)
  returning id into v_new;

  if v_old.id is not null then
    update user_facts set superseded_by = v_new where id = v_old.id;
  end if;
  return v_new;
end;
$$;


-- 9. Retrieval (2.5: full-text only) ---------------------------------------------------------------
-- Step 1, candidates: summaries from the user's other threads that share a word with the message.
--   Every word is OR'ed. websearch_to_tsquery would AND them, and a whole chat message then matches
--   almost nothing.
--   Postgres ranking ignores how common a word is, so here each word counts by its rarity in this
--   user's own summaries: ln(1 + summaries / summaries containing it). Words in more than half of
--   them (grow, plant, light) are dropped, and so are chat filler (go, get, think) and bare numbers.
--   The floor: a match must be worth at least one word found in a fifth of the user's summaries,
--   and at least half the best match. Nothing passes: inject nothing.
-- Step 2, order: match + ln(recency), where recency = 1 / (1 + (days / 7)^0.81), counted from last
--   use (or creation if never used). The match is already on a log scale, so adding ln(recency) is
--   multiplying by recency: an old, strong match can still beat a recent, weak one. One per thread.
-- The caller adds the most recent other-thread summary for continuity and the facts block,
-- applies fGate (grounding: at most 1), and logs what it injected in memory_retrievals.

create or replace function public.match_memories(
  p_user        uuid,
  p_thread      uuid,                  -- the current thread; its own summaries are skipped
  p_message     text,
  p_pick        integer default 3,
  p_common      real    default 0.5,   -- drop words in more than this share of the user's summaries
  p_floor_share real    default 0.2,   -- floor: as strong as one word in this share of them
  p_relative    real    default 0.5)   -- and at least this fraction of the best match
returns table (id uuid, thread_id uuid, summary text, frame_tag text, tab text, created_at timestamptz,
               matched_words text[], text_score real, recency real, score real)
language sql stable
set search_path = public
as $$
  with mine as (
    select sm.id, sm.thread_id, sm.summary, sm.frame_tag, sm.tab, sm.created_at, sm.last_used_at, sm.fts
      from session_memories sm
     where sm.user_id = p_user
  ),
  total as (
    select count(*)::float8 as docs from mine
  ),
  filler as (
    -- chat words that say nothing about the topic; Postgres stems them, so the list stays plain
    select unnest(tsvector_to_array(to_tsvector('english',
      'go going get got make take want need know think like feel look say tell thing stuff really still '
      'also maybe today tonight yesterday tomorrow lol yeah yes ok okay hey thanks good bad new time way '
      'lot much many even back well right sure try use help start keep let come see one kind pretty '
      'little bit anything something everything could would might gonna wanna gotta hmm idk'))) as word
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
    select x.word, x.wq, ln(1 + total.docs / x.ndoc) as idf
      from (select words.word, words.wq,
                   (select count(*) from mine where mine.fts @@ words.wq)::float8 as ndoc
              from words) x, total
     where x.ndoc > 0
       and x.ndoc <= greatest(2, p_common * total.docs)
  ),
  hits as (
    select mine.id,
           sum(w.idf)                                  as text_score,
           array_agg(w.word order by w.idf desc)       as matched_words
      from mine
      join weighted w on mine.fts @@ w.wq
     where p_thread is null or mine.thread_id <> p_thread
     group by mine.id
  ),
  strong as (
    select hits.*
      from hits
     where hits.text_score >= ln(1 + 1 / p_floor_share)
       and hits.text_score >= p_relative * (select max(h.text_score) from hits h)
  ),
  scored as (
    select mine.*, strong.text_score, strong.matched_words,
           (1 / (1 + power(greatest(extract(epoch from now() - coalesce(mine.last_used_at, mine.created_at)), 0)
                           / 604800.0, 0.81)))::float8 as recency
      from strong
      join mine on mine.id = strong.id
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


-- 10. Function grants: service role only. Postgres grants EXECUTE to PUBLIC by default (the gap
-- 016 noted), and match_memories takes a user id, so leaving it open would let any signed-in
-- user read anyone's summaries.

revoke all on function public.threads_to_summarize(uuid, uuid, interval, interval, integer, integer) from public, anon, authenticated;
revoke all on function public.open_segment(uuid, integer)                                            from public, anon, authenticated;
revoke all on function public.save_segment(uuid, uuid, uuid, text, text, text, integer, uuid[])      from public, anon, authenticated;
revoke all on function public.upsert_fact(uuid, text, text, boolean, uuid)                           from public, anon, authenticated;
revoke all on function public.match_memories(uuid, uuid, text, integer, real, real, real)            from public, anon, authenticated;
grant execute on function public.threads_to_summarize(uuid, uuid, interval, interval, integer, integer) to service_role;
grant execute on function public.open_segment(uuid, integer)                                            to service_role;
grant execute on function public.save_segment(uuid, uuid, uuid, text, text, text, integer, uuid[])      to service_role;
grant execute on function public.upsert_fact(uuid, text, text, boolean, uuid)                           to service_role;
grant execute on function public.match_memories(uuid, uuid, text, integer, real, real, real)            to service_role;


-- Not changed here, for Mike to decide:
-- delete_account() (016) copies summaries from data-opt-in threads into retained_memories before
-- deleting. The new summaries carry more specifics (names, numbers, setups) than the 120-token
-- ones did, so the copy-out carries more too. Options: copy only the topic and decisions lines,
-- or keep copying whole summaries. Facts are never copied out either way.
