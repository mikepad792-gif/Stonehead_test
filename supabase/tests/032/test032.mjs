// Tests 032_notice_and_update_emails.sql on Postgres 17 (PGlite), on every migration in
// supabase/migrations applied in order: the two users columns, what existing rows get, and that
// only the service role can write them.
//
//   cd supabase/tests/032 && npm i && node test032.mjs
//
// The app's side (profile-get, profile-settings, the unsubscribe link, the sender) is in
// scripts/update-notice-check.mjs.
import { PGlite } from "@electric-sql/pglite";
import { readFileSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";

const MIGRATIONS = fileURLToPath(new URL("../../migrations/", import.meta.url));
const M032 = "032_notice_and_update_emails.sql";
const db = new PGlite();
const q = async (sql, params = []) => (await db.query(sql, params)).rows;
const one = async (sql, params = []) => (await q(sql, params))[0];
let pass = 0, fail = 0;
const ok = (cond, name, extra = "") => {
  if (cond) pass++; else fail++;
  console.log(`${cond ? "PASS" : "FAIL"}  ${name}${extra ? "  " + extra : ""}`);
};
const refused = async (sql, params = []) => {
  try { await q(sql, params); return null; } catch (e) { return e.message; }
};
const apply = (f) => db.exec(readFileSync(MIGRATIONS + f, "utf8").replace(/create extension[^;]*;/gi, ""));

// auth.uid() reads a setting here, so a test can act as one user. service_role skips row level
// security, as on Supabase.
await db.exec(`
  create role anon; create role authenticated; create role service_role bypassrls;
  create schema if not exists auth;
  create function auth.uid() returns uuid language sql stable as $$ select nullif(current_setting('test.uid', true), '')::uuid $$;
  create function public.uuid_generate_v4() returns uuid language sql volatile as $$ select gen_random_uuid() $$;
  grant usage on schema public to anon, authenticated, service_role;
  grant usage on schema auth to anon, authenticated, service_role;
  grant execute on function auth.uid() to anon, authenticated, service_role;
`);
// Supabase grants the API roles everything on new tables by default. Recreate that before the
// migrations run, so the revokes in 021 and 032 are what decides who can write users.
await db.exec("alter default privileges in schema public grant all on tables to anon, authenticated, service_role");

const files = readdirSync(MIGRATIONS).filter((f) => f.endsWith(".sql")).sort();
ok(files.includes(M032), `${M032} is in supabase/migrations`);
for (const f of files.filter((f) => f < M032)) await apply(f);
// Two accounts from before 032.
const A = "00000000-0000-4000-8000-00000000000a";
const B = "00000000-0000-4000-8000-00000000000b";
await q(`insert into public.users (id, email, username, password_hash) values
  ($1, 'a@example.com', 'a', 'x'), ($2, 'b@example.com', 'b', 'x')`, [A, B]);
for (const f of files.filter((f) => f >= M032)) await apply(f);

// ── The columns ──────────────────────────────────────────────────────
const cols = await q(`select column_name, data_type, is_nullable, column_default from information_schema.columns
                       where table_schema = 'public' and table_name = 'users' and column_name in ('notice_seen', 'notify_updates_at')
                       order by column_name`);
ok(cols.length === 2
  && cols[0].column_name === "notice_seen" && cols[0].data_type === "text" && cols[0].is_nullable === "YES" && cols[0].column_default === null
  && cols[1].column_name === "notify_updates_at" && cols[1].data_type === "timestamp with time zone" && cols[1].is_nullable === "YES" && cols[1].column_default === null,
  "users.notice_seen (text) and users.notify_updates_at (timestamptz), both nullable with no default", JSON.stringify(cols));
const before = await q("select id, notice_seen, notify_updates_at from public.users order by id");
ok(before.length === 2 && before.every((r) => r.notice_seen === null && r.notify_updates_at === null),
  "accounts from before 032 have seen no notice and aren't opted in", JSON.stringify(before));
const fresh = await one("insert into public.users (email, username, password_hash) values ('c@example.com', 'c', 'x') returning notice_seen, notify_updates_at");
ok(fresh.notice_seen === null && fresh.notify_updates_at === null, "a new account starts the same way");

// ── Who can write them ───────────────────────────────────────────────
const privs = await q(`
  select r.rolname, c.col,
         has_column_privilege(r.rolname, 'public.users', c.col, 'insert') as can_insert,
         has_column_privilege(r.rolname, 'public.users', c.col, 'update') as can_update,
         has_column_privilege(r.rolname, 'public.users', c.col, 'select') as can_select
    from (values ('anon'), ('authenticated'), ('service_role')) r(rolname)
   cross join (values ('notice_seen'), ('notify_updates_at')) c(col)
   order by r.rolname, c.col`);
const by = (role) => privs.filter((p) => p.rolname === role);
ok([...by("anon"), ...by("authenticated")].every((p) => !p.can_insert && !p.can_update),
  "anon and authenticated can't insert or update either column", JSON.stringify(privs.filter((p) => p.rolname !== "service_role")));
ok(by("service_role").every((p) => p.can_insert && p.can_update && p.can_select), "the service role can write and read both");

// For real: a session token can't set either one, even on its own row.
await db.exec(`set test.uid = '${A}'`);
for (const role of ["anon", "authenticated"]) {
  await db.exec(`set role ${role}`);
  const upd = await refused("update public.users set notify_updates_at = now() where id = $1", [A]);
  const upd2 = await refused("update public.users set notice_seen = '2026-12-brain-work' where id = $1", [A]);
  await db.exec("reset role");
  ok(/permission denied/.test(upd || "") && /permission denied/.test(upd2 || ""), `${role}: updating notify_updates_at or notice_seen is refused`, `${upd} / ${upd2}`);
}
// It can still read them, on its own row only.
await q("update public.users set notice_seen = '2026-12-brain-work', notify_updates_at = now() where id = $1", [A]);
await db.exec("set role authenticated");
const seen = await q("select id, notice_seen, notify_updates_at is not null as opted_in from public.users");
await db.exec("reset role");
ok(seen.length === 1 && seen[0].id === A && seen[0].notice_seen === "2026-12-brain-work" && seen[0].opted_in === true,
  "a signed-in user reads both on their own row, and no one else's", JSON.stringify(seen));
await db.exec("reset test.uid");

// The service role (the Netlify functions) sets and clears them.
await db.exec("set role service_role");
const set = await refused("update public.users set notice_seen = '2026-12-brain-work', notify_updates_at = now() where id = $1", [B]);
const clear = await refused("update public.users set notify_updates_at = null where id = $1", [B]);
await db.exec("reset role");
const b = await one("select notice_seen, notify_updates_at from public.users where id = $1", [B]);
ok(set === null && clear === null && b.notice_seen === "2026-12-brain-work" && b.notify_updates_at === null,
  "the service role sets both and clears notify_updates_at", `${set} / ${clear} / ${JSON.stringify(b)}`);

// ── Running it again ─────────────────────────────────────────────────
// A column grant added by hand is taken back by 032's table-level revoke.
await db.exec("grant update (notify_updates_at) on public.users to authenticated");
const granted = (await one("select has_column_privilege('authenticated', 'public.users', 'notify_updates_at', 'update') as p")).p;
await apply(M032);
const after = (await one("select has_column_privilege('authenticated', 'public.users', 'notify_updates_at', 'update') as p")).p;
ok(granted === true && after === false, "running 032 again takes back a column grant made by hand", `before ${granted}, after ${after}`);
const kept = await one("select notice_seen, notify_updates_at is not null as opted_in from public.users where id = $1", [A]);
ok(kept.notice_seen === "2026-12-brain-work" && kept.opted_in === true, "and leaves what's stored alone", JSON.stringify(kept));

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
