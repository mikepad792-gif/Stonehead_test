-- ============================================================
-- 028: memory 2.5, retrieval junk words
-- ============================================================
-- memory_retrievals.matched_words on Stonehead_test showed single-word matches on "day", "old",
-- "trim" and "ve" (from "i've": the english parser splits it into "i" and "ve").
--   - words under 3 letters and contraction fragments (ve, ll, re, nt, s, d, m) are skipped
--   - an everyday-word list (day, old, long, time, work, home, back, today, night, good, trim, ...)
--     whose words can still count alongside a specific word, but can never be the only one
-- The rest of the 027 floor is unchanged: 2 distinct matched words, or 1 word found in only one of
-- the user's other summaries, and at least half the best match. Same signature as 027, so the
-- grants carry over; they are restated below anyway.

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
  everyday as (
    -- ordinary words that can match alongside a specific one, but never alone
    select unnest(tsvector_to_array(to_tsvector('english',
      'day days old long short time times work working job home house back today night morning '
      'evening week weekend month year good great nice fine big small first next last people '
      'person man guy friend friends place car drive run running trim plant plants grow growing '
      'weed smoke smoking strain strains bud buds light lights water room life world music'))) as word
  ),
  words as (
    -- each distinct word of the message as an exact one-word query (quoted, so no syntax errors)
    select w as word,
           ('''' || replace(replace(w, '\', '\\'), '''', '''''') || '''')::tsquery as wq
      from unnest(tsvector_to_array(to_tsvector('english', coalesce(p_message, '')))) as w
     where w !~ '^[0-9]+([.,][0-9]+)?$'
       and w not in (select word from filler)
       and length(w) >= 3                                   -- "ve" (i've), "ll", "re", "nt", "s", "d", "m"
       and w not in ('ve', 'll', 're', 'nt', 's', 'd', 'm')  -- (kept explicit: the rule says so)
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
           array_agg(w.word order by w.idf desc)       as matched_words,
           count(*) filter (where w.word not in (select word from everyday)) as n_specific
      from mine
      join weighted w on mine.fts @@ w.wq
     group by mine.id
  ),
  strong as (
    select hits.*
      from hits
     where (hits.n_words >= p_min_words or hits.rarest = 1)
       and hits.n_specific >= 1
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

revoke all on function public.match_memories(uuid, uuid, text, integer, real, integer, real)
  from public, anon, authenticated;
grant execute on function public.match_memories(uuid, uuid, text, integer, real, integer, real) to service_role;
