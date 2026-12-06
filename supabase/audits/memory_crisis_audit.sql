-- memory_crisis_audit.sql
-- Read-only. Lists saved memory rows whose text matches crisis terms or
-- rules talk ("not retained", "per the rules", ...). Run on live after
-- migrations 026/027 are applied. It deletes nothing: review each row, then
-- remove what should go by id.
--
-- The same terms as lib/memoryFilter.js memoryLeakReasons().

with terms(kind, pattern) as (values
  ('crisis', '\msuicid'),
  ('crisis', '\mkill(ing)? (my|him|her|them)sel(f|ves)\M'),
  ('crisis', '\mend(ing)? (my|his|her|their|your) li(fe|ves)\M'),
  ('crisis', '\mself[- ]?harm'),
  ('crisis', '\m988\M'),
  ('crisis', '\mcrisis (text )?line\M'),
  ('crisis', '\mhurt(ing)? (my|your)sel(f|ves)\M'),
  ('rules',  '\mnot retained\M'),
  ('rules',  '\mno summary\M'),
  ('rules',  '\mper (the|my|these|those) (memory )?(rules|guidelines)\M'),
  ('rules',  '\mexclu(sion|ded|de)\M'),
  ('rules',  '\m(summary|facts?) (is |are |was |were )?(omitted|withheld|left out)\M')
)
select 'session_memories' as source, m.id, m.user_id, m.thread_id, m.created_at,
       array_agg(distinct t.kind) as kinds, left(m.summary, 200) as text
from public.session_memories m
join terms t on m.summary ~* t.pattern
group by m.id
union all
select 'user_facts', f.id, f.user_id, f.source_thread_id, f.created_at,
       array_agg(distinct t.kind), f.fact_key || ': ' || left(f.value, 200)
from public.user_facts f
join terms t on f.value ~* t.pattern
group by f.id
order by created_at desc;
