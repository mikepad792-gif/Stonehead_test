// Tests 031_chip_stats.sql on Postgres 17 (PGlite), on every migration in supabase/migrations
// applied in order: the counts table, bump_chip(), the thread columns, and who can do what.
//
//   cd supabase/tests/026 && npm i && node test031.mjs
//
// chat-send's side (which chips count, once per thread) is in scripts/chat-send-check.mjs.
import { PGlite } from "@electric-sql/pglite";
import { readFileSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";

const MIGRATIONS = fileURLToPath(new URL("../../migrations/", import.meta.url));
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

await db.exec(`
  create role anon; create role authenticated; create role service_role;
  create schema if not exists auth;
  create function auth.uid() returns uuid language sql stable as $$ select null::uuid $$;
  create function public.uuid_generate_v4() returns uuid language sql volatile as $$ select gen_random_uuid() $$;
`);
for (const f of readdirSync(MIGRATIONS).filter((f) => f.endsWith(".sql")).sort()) {
  await db.exec(readFileSync(MIGRATIONS + f, "utf8").replace(/create extension[^;]*;/gi, ""));
}
// Supabase grants the API roles everything on new tables and functions by default; recreate that
// for chip_stats and bump_chip, then run 031 again so its revokes are what's tested.
await db.exec(`
  grant all on public.chip_stats to anon, authenticated, service_role;
  grant execute on function public.bump_chip(text, text, text) to public;
`);
await db.exec(readFileSync(MIGRATIONS + "031_chip_stats.sql", "utf8"));
ok(true, "031 runs a second time");
await db.exec("grant usage on schema public to anon, authenticated, service_role");

const TODAY = (await one("select (now() at time zone 'America/Los_Angeles')::date::text as d")).d;
const rows = () => q("select day::text, tab, chip, shown, picked, replied from chip_stats order by tab, chip");
const CHIP = "what's a rabbit hole worth falling into?";

// ── The table and the thread columns ──────────────────────────────────
const cols = await q(`select column_name, data_type, is_nullable, column_default from information_schema.columns
                       where table_schema = 'public' and table_name = 'chip_stats' order by ordinal_position`);
ok(JSON.stringify(cols.map((c) => c.column_name)) === '["day","tab","chip","shown","picked","replied"]',
  "chip_stats holds day, tab, chip and the three counts, and nothing that points at a person", cols.map((c) => c.column_name).join(","));
ok(cols.filter((c) => ["shown", "picked", "replied"].includes(c.column_name)).every((c) => c.data_type === "integer" && c.column_default === "0" && c.is_nullable === "NO"),
  "the counts are integers that start at 0");
const pk = await q(`select a.attname from pg_index i join pg_attribute a on a.attrelid = i.indrelid and a.attnum = any(i.indkey)
                     where i.indrelid = 'public.chip_stats'::regclass and i.indisprimary order by array_position(i.indkey, a.attnum)`);
ok(pk.map((r) => r.attname).join(",") === "day,tab,chip", "primary key (day, tab, chip)", pk.map((r) => r.attname).join(","));
const tcols = await q(`select column_name, data_type, is_nullable, column_default from information_schema.columns
                        where table_schema = 'public' and table_name = 'threads' and column_name in ('started_chip', 'chip_replied') order by column_name`);
ok(tcols.length === 2 && tcols[0].column_name === "chip_replied" && tcols[0].data_type === "boolean" && tcols[0].is_nullable === "NO" && tcols[0].column_default === "false"
  && tcols[1].column_name === "started_chip" && tcols[1].data_type === "text" && tcols[1].is_nullable === "YES" && tcols[1].column_default === null,
  "threads.started_chip (text, null until a chip starts it) and threads.chip_replied (false)", JSON.stringify(tcols));

// ── Who can do what ──────────────────────────────────────────────────
const privs = await q(`
  select r.rolname,
         has_table_privilege(r.rolname, 'public.chip_stats', 'select') as can_read,
         has_table_privilege(r.rolname, 'public.chip_stats', 'insert') or has_table_privilege(r.rolname, 'public.chip_stats', 'update')
           or has_table_privilege(r.rolname, 'public.chip_stats', 'delete') or has_table_privilege(r.rolname, 'public.chip_stats', 'truncate') as can_write,
         has_function_privilege(r.rolname, 'public.bump_chip(text, text, text)', 'execute') as can_bump
    from (values ('anon'), ('authenticated'), ('service_role')) r(rolname) order by r.rolname`);
const priv = Object.fromEntries(privs.map((p) => [p.rolname, p]));
ok(!priv.anon.can_read && !priv.anon.can_write && !priv.anon.can_bump && !priv.authenticated.can_read && !priv.authenticated.can_write && !priv.authenticated.can_bump,
  "anon and authenticated can't read chip_stats, write it, or call bump_chip", JSON.stringify(privs));
ok(priv.service_role.can_read && !priv.service_role.can_write && priv.service_role.can_bump,
  "the service role reads chip_stats and calls bump_chip, but can't write the table directly", JSON.stringify(priv.service_role));
ok((await one("select relrowsecurity from pg_class where oid = 'public.chip_stats'::regclass")).relrowsecurity
  && (await one("select count(*)::int as n from pg_policies where schemaname = 'public' and tablename = 'chip_stats'")).n === 0,
  "row level security is on, with no policies");
ok((await one("select prosecdef from pg_proc where oid = 'public.bump_chip(text, text, text)'::regprocedure")).prosecdef,
  "bump_chip is security definer");

// The roles, for real.
await db.exec("set role service_role");
const asService = await refused("select public.bump_chip('vibe', $1, 'shown')", [CHIP]);
const directWrite = await refused("insert into public.chip_stats (day, tab, chip) values (current_date, 'vibe', 'x')");
const serviceRead = await refused("select * from public.chip_stats");
await db.exec("reset role");
ok(asService === null, "the service role's bump_chip call writes, through the function", asService || "");
ok(/permission denied/.test(directWrite || ""), "the service role's direct insert is refused", directWrite || "no error");
ok(serviceRead === null, "the service role can read the counts", serviceRead || "");
for (const role of ["anon", "authenticated"]) {
  await db.exec(`set role ${role}`);
  const bump = await refused("select public.bump_chip('vibe', $1, 'picked')", [CHIP]);
  const read = await refused("select * from public.chip_stats");
  await db.exec("reset role");
  ok(/permission denied/.test(bump || "") && /permission denied/.test(read || ""), `${role}: bump_chip and reading chip_stats are refused`, `${bump} / ${read}`);
}
await db.exec("delete from chip_stats");

// ── bump_chip ────────────────────────────────────────────────────────
await q("select bump_chip('vibe', $1, 'shown')", [CHIP]);
let r = await rows();
ok(r.length === 1 && r[0].day === TODAY && r[0].tab === "vibe" && r[0].chip === CHIP && r[0].shown === 1 && r[0].picked === 0 && r[0].replied === 0,
  "the first bump makes the day's row with that count at 1", JSON.stringify(r));
await q("select bump_chip('vibe', $1, 'shown')", [CHIP]);
await q("select bump_chip('vibe', $1, 'picked')", [CHIP]);
await q("select bump_chip('vibe', $1, 'replied')", [CHIP]);
r = await rows();
ok(r.length === 1 && r[0].shown === 2 && r[0].picked === 1 && r[0].replied === 1, "later bumps add to that row, each to its own count", JSON.stringify(r));
await q("select bump_chip('plant', $1, 'shown')", [CHIP]);
ok((await rows()).length === 2, "the same text on another tab is its own row");
ok((await one("select day::text from chip_stats limit 1")).day === TODAY
  && (await one("select prosrc from pg_proc where oid = 'public.bump_chip(text, text, text)'::regprocedure")).prosrc.includes("at time zone 'America/Los_Angeles'"),
  "the day is the Pacific calendar day, whatever the database's time zone", TODAY);

for (const [args, why] of [
  [["vibe", CHIP, "clicked"], "an unknown count"],
  [["vibe", CHIP, null], "no count"],
  [["chat", CHIP, "shown"], "an unknown tab"],
  [["vibe", "", "shown"], "empty chip text"],
  [["vibe", null, "shown"], "no chip text"],
  [["vibe", "x".repeat(201), "shown"], "chip text over 200 characters"],
]) {
  const before = JSON.stringify(await rows());
  const err = await refused("select bump_chip($1, $2, $3)", args);
  ok(err && /bump_chip/.test(err) && JSON.stringify(await rows()) === before, `refused: ${why}, nothing written`, err || "no error");
}

// Deleting a thread takes its chip columns with it; the counts stay, since they point at nothing.
const u = (await one("insert into users (email, username, password_hash) values ('chip@test', 'chip@test', 'x') returning id")).id;
const t = (await one("insert into threads (user_id, tab, started_chip) values ($1, 'vibe', $2) returning id, chip_replied", [u, CHIP]));
ok(t.chip_replied === false, "a new thread starts with chip_replied false");
await q("delete from threads where id = $1", [t.id]);
ok((await rows()).length === 2, "deleting a thread leaves the anonymous counts");

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
