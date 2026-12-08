-- 032_notice_and_update_emails.sql
-- One-time in-app notices, and the update-email opt-in.
--
--   users.notice_seen        The id of the last in-app notice this account
--                            dismissed (NOTICE_ID in src/notice.js), or null.
--                            The app shows the current notice while this
--                            differs from it, so a notice shows once per
--                            account, not once per device.
--   users.notify_updates_at  When the account asked for update emails, or null
--                            for not opted in. Set by "yes, email me" on the
--                            notice or by the profile switch; cleared by the
--                            switch or by the unsubscribe link in an email.
--
-- Both are written only by Netlify functions through the service role
-- (api/profile-settings.js, api/updates-unsubscribe.js). 021 already took
-- every write privilege on users away from anon and authenticated, and new
-- columns inherit that. The revoke below says it again for this migration:
-- revoking a table privilege also revokes it from every column, so a column
-- grant added by hand later can't quietly let a session token write these.
-- A user can still read both on their own row (users_select_own).
--
-- Existing rows get nulls: no notice seen, not opted in. Safe to run again.

alter table public.users add column if not exists notice_seen text;
alter table public.users add column if not exists notify_updates_at timestamptz;

revoke insert, update, delete, truncate on public.users from anon, authenticated;

-- Check afterwards. The first query should list both columns (nullable, no
-- default); the second should say false on every row.
--
-- select column_name, data_type, is_nullable, column_default
--   from information_schema.columns
--  where table_schema = 'public' and table_name = 'users'
--    and column_name in ('notice_seen', 'notify_updates_at');
--
-- select r.rolname, c.col,
--        has_column_privilege(r.rolname, 'public.users', c.col, 'insert') as can_insert,
--        has_column_privilege(r.rolname, 'public.users', c.col, 'update') as can_update
--   from (values ('anon'), ('authenticated')) r(rolname)
--  cross join (values ('notice_seen'), ('notify_updates_at')) c(col);
