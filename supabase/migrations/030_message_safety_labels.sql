-- 030_message_safety_labels.sql
-- Safety labels on each message, so the segment writer leaves out only the stretch of a
-- thread around a crisis instead of the whole segment (lib/safetySpan.js).
--
--   safety_tier  0, 1 or 2: the crisis detector's tier for the user turn (lib/crisisDetect.js,
--                detectCrisis scored with history, as chat-send runs it). StoneHead's reply
--                carries the labels of the turn it answers.
--   safety_mode  null, 'crisis' (tier 2), 'checkin' (tier 1: StoneHead asks first), or
--                'post_crisis' (the turn that released the post-crisis window, and its reply).
--
-- NULL safety_tier means the message was written before this migration (or by a path that
-- doesn't label, like the under-13 reply): the writer treats a stretch holding one the way it
-- always has, closing the whole segment if it holds a crisis reply.
--
-- Written only by chat-send through the service role. Never shown in the app (the API selects
-- named columns), never sent to the model (chat-send's history reads id, role, content and
-- content_augmented), and deleted with the message, since they are columns on its row.
--
-- The app's public roles can still read their own messages through RLS (021 kept the select
-- policies), so their SELECT is narrowed to the columns that existed before: a user's own
-- session can't read the labels. Nothing in the app reads messages with those roles.
-- Safe to run again.

alter table public.messages
  add column if not exists safety_tier smallint,
  add column if not exists safety_mode text;

alter table public.messages drop constraint if exists messages_safety_tier_check;
alter table public.messages add constraint messages_safety_tier_check
  check (safety_tier is null or safety_tier in (0, 1, 2));

alter table public.messages drop constraint if exists messages_safety_mode_check;
alter table public.messages add constraint messages_safety_mode_check
  check (safety_mode is null or safety_mode in ('crisis', 'checkin', 'post_crisis'));

revoke select on public.messages from anon, authenticated;
grant select (id, thread_id, role, content, content_augmented, tokens_in, tokens_out, created_at, app_version)
  on public.messages to anon, authenticated;

-- Check afterwards: both columns exist, and the public roles can't read them.
--
-- select column_name, data_type from information_schema.columns
--  where table_schema = 'public' and table_name = 'messages' and column_name like 'safety_%';
--
-- select r.rolname, c.col, has_column_privilege(r.rolname, 'public.messages', c.col, 'select') as can_read
--   from (values ('anon'), ('authenticated')) r(rolname)
--  cross join (values ('content'), ('safety_tier'), ('safety_mode')) c(col);
