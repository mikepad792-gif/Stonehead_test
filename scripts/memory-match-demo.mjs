// scripts/memory-match-demo.mjs
// Seeds 22 fake session summaries (scripts/memory-match-seed.mjs) for a throwaway test user and shows what
// match_memories() (migrations 026, 027) picks, and what chat-send would inject
// (selectSessionMemories: the picks plus the most recent other-thread summary).
//
//   node scripts/memory-match-demo.mjs            local Postgres (PGlite) on the real migrations;
//                                                 needs `npm i` in supabase/tests/026 first
//   node scripts/memory-match-demo.mjs --sql      print one SQL block that seeds, queries and
//                                                 deletes the test user, for the Supabase SQL editor
//                                                 (Stonehead_test only)
//
// The test user and everything under it is deleted at the end (cascade).

import { readFileSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { SEED, MESSAGES, DEMO_USER, CURRENT, seedSql, sqlString } from "./memory-match-seed.mjs";

const DAY = 86400000;

if (process.argv.includes("--sql")) {
  // One block: seed, show picks for each message, delete. Thread ids are fixed,
  // so run it only where those ids are free (a test project).
  const queries = MESSAGES.map(([label, msg]) =>
    `select ${sqlString(label)} as test, ${sqlString(msg)} as message, m.score, m.matched_words, left(m.summary, 70) as summary\n` +
    `  from (select 1) x left join public.match_memories(${sqlString(DEMO_USER)}, '${CURRENT}', ${sqlString(msg)}) m on true`
  ).join("\nunion all\n");
  console.log(`begin;\n${seedSql(DEMO_USER)}\ncreate temp table demo_out on commit drop as\n${queries};\nselect * from demo_out;\ndelete from public.users where id = ${sqlString(DEMO_USER)};\ncommit;`);
  process.exit(0);
}

// ── Local run: PGlite on every migration in supabase/migrations ─────
const testsDir = new URL("../supabase/tests/026/", import.meta.url);
let PGlite;
try {
  ({ PGlite } = await import(new URL("node_modules/@electric-sql/pglite/dist/index.js", testsDir).href));
} catch {
  console.error("PGlite not installed: run `npm i` in supabase/tests/026 first.");
  process.exit(1);
}
const MIGRATIONS = fileURLToPath(new URL("../supabase/migrations/", import.meta.url));
const db = new PGlite();
await db.exec(`
  create role anon; create role authenticated; create role service_role;
  create schema if not exists auth;
  create function auth.uid() returns uuid language sql stable as $$ select null::uuid $$;
  create function public.uuid_generate_v4() returns uuid language sql volatile as $$ select gen_random_uuid() $$;
`);
for (const f of readdirSync(MIGRATIONS).filter((f) => f.endsWith(".sql")).sort()) {
  await db.exec(readFileSync(MIGRATIONS + f, "utf8").replace(/create extension[^;]*;/gi, ""));
}
await db.exec(seedSql(DEMO_USER));

process.env.SUPABASE_URL ||= "http://localhost";
process.env.SUPABASE_ANON_KEY ||= "x";
process.env.SUPABASE_SERVICE_ROLE_KEY ||= "x";
process.env.AI_MODEL ||= "demo/model";
const { selectSessionMemories } = await import("../lib/sessionMemory.js");

const recent = (await db.query(
  "select id, thread_id, summary, created_at from session_memories where user_id = $1 order by created_at desc limit 5",
  [DEMO_USER])).rows;
const short = (s) => (s.length > 72 ? s.slice(0, 72) + "…" : s);
const ago = (d) => `${Math.round((Date.now() - new Date(d).getTime()) / DAY)}d`;

console.log(`test user has ${SEED.length} summaries; messages sent from a thread with none\n`);
for (const [label, msg] of MESSAGES) {
  const matches = (await db.query("select * from match_memories($1, $2, $3)", [DEMO_USER, CURRENT, msg])).rows;
  const picked = selectSessionMemories({ matches, recent, threadId: CURRENT });
  console.log(`"${msg}"  (${label})`);
  if (matches.length === 0) console.log("  match_memories: nothing passes the floor");
  for (const m of matches) {
    console.log(`  match  ${m.score.toFixed(2)}  [${m.matched_words.join(",")}]  ${ago(m.created_at)}  ${short(m.summary)}`);
  }
  console.log(`  injected: ${picked.map((p) => `${p.source} ${ago(p.created_at)}`).join(", ") || "nothing"}\n`);
}
