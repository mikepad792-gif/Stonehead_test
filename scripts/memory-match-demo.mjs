// scripts/memory-match-demo.mjs
// Seeds 20 fake session summaries for a throwaway test user and shows what
// match_memories() (migration 026) picks, and what chat-send would inject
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

const DAY = 86400000;

// [days ago, tab, summary]. Written the way the 8-message summarizer writes them.
export const SEED = [
  [0.5, "vibe", "Unwound after a long double shift at the warehouse. Talked music for the drive home, mostly old Outkast, and picked a mellow hybrid for the evening."],
  [1, "plant", "Checking trichomes on the Northern Lights with a jeweler's loupe. Mostly cloudy, a few amber. Decided to give it four more days before the chop."],
  [2, "vibe", "Planning a camping trip to Big Sur with two friends next month. Wants something low-key for the campfire that won't make them paranoid around strangers."],
  [3, "plant", "Set up a second fan in the 2x4 tent. Humidity dropped from 70 to 55 overnight. Happy with airflow now."],
  [5, "vibe", "Talked through a rough week at work after a manager change. Mostly venting; ended on what they want to do with their weekend."],
  [7, "plant", "Topping vs LST on the autoflowers. Going with LST only since autos don't recover well from topping."],
  [10, "vibe", "Got into an argument about whether Pineapple Express the movie holds up. Watching it again Saturday to settle it."],
  [14, "plant", "Ordered a Spider Farmer SF2000 to replace the blurple light. Asked about hanging height for seedlings."],
  [18, "vibe", "Shared that their sister is moving to Denver. Mixed feelings, proud but going to miss Sunday dinners."],
  [21, "plant", "Fungus gnats in the seedling pots. Plan: let the topsoil dry out, yellow sticky traps, and a layer of sand on top."],
  [25, "vibe", "Asked for edible dosing advice for a first-timer friend. Settled on 2.5 mg and waiting two hours before any more."],
  [30, "plant", "First harvest of the Zkittlez. Hung it to dry in the closet at about 60 degrees and 60 percent humidity."],
  [35, "vibe", "Talked about learning guitar again. Stuck on barre chords; going to practice ten minutes a day."],
  [40, "plant", "Their dog Rocket tipped over the seedling tray and chewed two Gelato seedlings. Moving seedlings to a high shelf."],
  [45, "vibe", "Excited about a new taco truck near the apartment, birria every Thursday. Wants a strain for a lazy food night."],
  [52, "plant", "Calcium deficiency on the Blue Dream: rusty spots on the newer leaves. Added CalMag at 1 ml per liter."],
  [60, "vibe", "Talked about their nephew's graduation party. Was in charge of the grill and is proud of how the brisket came out."],
  [70, "plant", "Germinating Gorilla Glue seeds with the paper towel method. Three of five popped in 48 hours."],
  [85, "vibe", "Hiking Mount Tam at sunrise. Prefers a clear-headed sativa for long hikes, nothing heavy."],
  [110, "plant", "Planning their very first grow. Bought a 2x4 tent and is choosing between soil and coco coir. Leaning soil to keep it simple."],
];

export const MESSAGES = [
  ["names something specific from an old summary (Zkittlez, 30 days)", "the zkittlez I hung in the closet is finally done curing, smells crazy"],
  ["names something from an older one (Rocket, 40 days)", "rocket got into my pots again lmao"],
  ["names something from the oldest one (soil vs coco, 110 days)", "thinking about trying coco coir this time instead of soil"],
  ["small talk", "how's it going"],
  ["filler", "lol ok"],
];

function sqlString(s) { return "'" + String(s).replace(/'/g, "''") + "'"; }

function seedSql(userId) {
  const lines = [
    `insert into public.users (id, email, username, password_hash) values (${sqlString(userId)}, ${sqlString(`match-demo-${userId.slice(0, 8)}@test.invalid`)}, ${sqlString(`match-demo-${userId.slice(0, 8)}`)}, 'x');`,
  ];
  SEED.forEach(([days, tab, summary], i) => {
    const at = `now() - interval '${Math.round(days * 24 * 60)} minutes'`;
    const t = `00000000-0000-4000-8000-${String(i + 1).padStart(12, "0")}`;
    lines.push(`insert into public.threads (id, user_id, tab, title, created_at, updated_at) values ('${t}', ${sqlString(userId)}, '${tab}', 'demo ${i + 1}', ${at}, ${at});`);
    lines.push(`insert into public.session_memories (user_id, thread_id, summary, frame_tag, tab, message_count, created_at) values (${sqlString(userId)}, '${t}', ${sqlString(summary)}, 'routine', '${tab}', 8, ${at});`);
  });
  // The "current" thread the demo messages are sent from: no summary yet.
  lines.push(`insert into public.threads (id, user_id, tab, title) values ('00000000-0000-4000-8000-000000000999', ${sqlString(userId)}, 'vibe', 'demo current');`);
  return lines.join("\n");
}

const CURRENT = "00000000-0000-4000-8000-000000000999";
const DEMO_USER = "11111111-2222-4333-8444-555555555555";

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
