// Tests 027_memory_2_5_b.sql and the Phase B memory writers on Postgres 17 (PGlite), on every
// migration in supabase/migrations applied in order. The writers in lib/ run end to end against it
// through a small supabase-js stand-in (pgliteSupabase.mjs); only the model is stubbed.
//
//   cd supabase/tests/026 && npm i && node test027.mjs
//
// Part 1  match floor and filler, matched_words in the log
// Part 2  segments close on quiet and at 40 messages; a duplicate writer is refused; facts replace
//         with history kept; only used memories get fresher
// Part 3  the dream pass: time fixed, contradictions replaced, locked facts untouched, blocked or
//         invented details never written, duplicates merged, as-of and cursor
// I/J/K   dates, never relative time; hard events once; summaries are what they said
import { PGlite } from "@electric-sql/pglite";
import { readFileSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { pgliteSupabase } from "./pgliteSupabase.mjs";
import { SEED, DEMO_USER, CURRENT, seedSql, threadId } from "../../../scripts/memory-match-seed.mjs";

process.env.SUPABASE_URL ||= "http://localhost";
process.env.SUPABASE_ANON_KEY ||= "x";
process.env.SUPABASE_SERVICE_ROLE_KEY ||= "x";
process.env.AI_MODEL ||= "test/model";
process.env.OPENROUTER_API_KEY ||= "x";

const MIGRATIONS = fileURLToPath(new URL("../../migrations/", import.meta.url));
const db = new PGlite();
const q = async (sql, params = []) => (await db.query(sql, params)).rows;
const one = async (sql, params = []) => (await q(sql, params))[0];
let pass = 0, fail = 0;
const ok = (cond, name, extra = "") => {
  if (cond) pass++; else fail++;
  console.log(`${cond ? "PASS" : "FAIL"}  ${name}${extra ? "  " + extra : ""}`);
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
// 030: the app's public roles can't read the safety labels (checked before the test-wide grant below).
{
  const g = await one(`select has_column_privilege('authenticated', 'public.messages', 'safety_tier', 'select') as tier,
                              has_column_privilege('anon', 'public.messages', 'safety_mode', 'select') as mode,
                              has_column_privilege('authenticated', 'public.messages', 'content', 'select') as content`);
  ok(!g.tier && !g.mode && g.content, "(030) the public roles can read their messages but not the safety labels", JSON.stringify(g));
}
await db.exec("grant select, insert, update, delete on all tables in schema public to anon, authenticated, service_role");

// The lib modules talk to PGlite; the model is a stub each test sets.
const { supabaseAdmin } = await import("../../../lib/supabase.js");
Object.assign(supabaseAdmin, pgliteSupabase(db));
let modelReply = () => ({});
let modelCalls = [];
globalThis.fetch = async (_url, init = {}) => {
  const body = JSON.parse(init.body);
  modelCalls.push(body);
  const content = JSON.stringify(modelReply(body));
  return new Response(JSON.stringify({ choices: [{ message: { content }, finish_reason: "stop" }] }),
    { status: 200, headers: { "Content-Type": "application/json" } });
};
const quiet = (fn) => async (...a) => {
  const saved = [console.warn, console.log];
  console.warn = () => {}; console.log = () => {};
  try { return await fn(...a); } finally { [console.warn, console.log] = saved; }
};
const { selectSessionMemories, logMemoryRetrievals } = await import("../../../lib/sessionMemory.js");
const { writeSegment: writeSegmentLoud, closeDueSegments } = await import("../../../lib/segmentMemory.js");
const { runDream: runDreamLoud, backfillFacts, checkChange, ungrounded } = await import("../../../lib/dreamMemory.js");
const { checkFact, normalizeFactKey, FACT_RULES: FACT_RULES_TEXT } = await import("../../../lib/userFacts.js");
const writeSegment = quiet(writeSegmentLoud);
const runDream = quiet(runDreamLoud);

const NOW = Date.now();
const ago = (min) => new Date(NOW - min * 60000).toISOString();
async function user(email) {
  return (await one("insert into users (email, username, password_hash) values ($1, $1, 'x') returning id", [email])).id;
}
async function thread(u, tab = "vibe", updatedMin = 0) {
  return (await one("insert into threads (user_id, tab, updated_at, created_at) values ($1,$2,$3,$3) returning id",
    [u, tab, ago(updatedMin)])).id;
}
// Messages one minute apart, ending endMin minutes ago. texts: [role, content] or a count.
async function msgs(t, texts, endMin = 0) {
  const list = typeof texts === "number"
    ? Array.from({ length: texts }, (_, i) => [i % 2 === 0 ? "user" : "assistant", `${i % 2 === 0 ? "user" : "assistant"} message ${i + 1}`])
    : texts;
  const ids = [];
  for (let i = 0; i < list.length; i++) {
    const [role, content] = list[i];
    ids.push((await one("insert into messages (thread_id, role, content, created_at) values ($1,$2,$3,$4) returning id",
      [t, role, content, ago(endMin + (list.length - 1 - i))])).id);
  }
  await q("update threads set updated_at = $2 where id = $1", [t, ago(endMin)]);
  return ids;
}
const due = (u, quietWin = "30 minutes") =>
  q("select thread_id from threads_to_summarize(p_user => $1, p_quiet => $2::interval)", [u, quietWin])
    .then((r) => r.map((x) => x.thread_id));

// ================================================================ Part 1: retrieval
await db.exec(seedSql(DEMO_USER));
const match = (msg) => q("select * from match_memories($1, $2, $3)", [DEMO_USER, CURRENT, msg]);
const recent = await q("select id, thread_id, summary, created_at from session_memories where user_id = $1 order by created_at desc limit 5", [DEMO_USER]);
const seedIdx = (needle) => SEED.findIndex(([, , s]) => s.includes(needle));
const boxerThread = threadId(seedIdx("boxer Duke"));
const darkThread = threadId(seedIdx("dark matter"));
const recentThread = threadId(0);

{
  const m = await match("my boxer is limping again");
  ok(m.length === 1 && m[0].thread_id === boxerThread, "(a) 'my boxer is limping again' finds the boxer chat and nothing else",
    JSON.stringify(m.map((x) => x.matched_words)));
  const picked = selectSessionMemories({ matches: m, recent, threadId: CURRENT });
  ok(picked.map((p) => p.thread_id).join() === [boxerThread, recentThread].join(),
    "(a) injected: the boxer chat, then the most recent one");
}
{
  const m = await match("do you remember that idea i mentioned a while back");
  ok(m.length === 0, "(b) a memory question with only filler matches nothing (not the dark-matter idea chat)",
    JSON.stringify(m.map((x) => x.matched_words)));
  const picked = selectSessionMemories({ matches: m, recent, threadId: CURRENT });
  ok(picked.length === 1 && picked[0].thread_id === recentThread, "(b) injects only the most recent summary");
}
{
  const m = await match("lol ok");
  const picked = selectSessionMemories({ matches: m, recent, threadId: CURRENT });
  ok(m.length === 0 && picked.length === 1 && picked[0].thread_id === recentThread, "(c) 'lol ok' injects only the most recent summary");
}
{
  // "seedling" is in 3 summaries, "tray" in 1: one shared ordinary word isn't enough, a unique one is.
  ok((await match("the seedling situation")).length === 0, "one word found in several summaries is not a match");
  const two = await match("seedling height under the light");
  ok(two.some((x) => x.matched_words.length >= 2), "two distinct matched words are a match",
    JSON.stringify(two.map((x) => x.matched_words)));
  const uniq = await match("that tray is cursed");
  ok(uniq.length === 1 && uniq[0].matched_words.join() === "tray", "one word found in only one summary is a match");
  ok((await match("dark matter detectors")).some((x) => x.thread_id === darkThread), "the dark-matter chat still comes back when asked about");
}
{
  // 028: junk words. "old" and "day"/"work" each sit in one seed summary, so the 027 floor let them
  // through alone; "ve" came from "i've".
  for (const msg of ["i've had a long day at work", "my old phone died", "back home tonight, good night", "ugh what a day"]) {
    const m = await match(msg);
    ok(m.length === 0, `(028) no match on everyday words alone: "${msg}"`, JSON.stringify(m.map((x) => x.matched_words)));
  }
  const all = await match("i've been listening to old outkast on the drive home");
  ok(all.every((x) => x.matched_words.every((w) => w.length >= 3 && !["ve", "ll", "re", "nt"].includes(w))),
    "(028) matched_words never holds a word under 3 letters or a contraction fragment", JSON.stringify(all.map((x) => x.matched_words)));
  ok(all.some((x) => x.matched_words.includes("outkast")), "(028) an everyday word still counts beside a specific one",
    JSON.stringify(all.map((x) => x.matched_words)));
  const T8 = await one("insert into threads (user_id, tab) values ($1, 'plant') returning id", [DEMO_USER]);
  await q("insert into session_memories (user_id, thread_id, summary, frame_tag, tab) values ($1, $2, 'Spent the evening on trim with the Fiskars snips; sugar leaves into a jar for edibles.', 'routine', 'plant')", [DEMO_USER, T8.id]);
  ok((await match("finally done with trim")).length === 0, "(028) 'trim' alone is not a match, even in one summary only");
  ok((await match("the fiskars snips for trim")).some((x) => x.thread_id === T8.id), "(028) trim beside a specific word still matches");
}
{
  const [msg] = await msgs(CURRENT, [["user", "my boxer is limping again"]]);
  const m = await match("my boxer is limping again");
  await logMemoryRetrievals({ userId: DEMO_USER, threadId: CURRENT, turnMsgId: msg,
    memories: selectSessionMemories({ matches: m, recent, threadId: CURRENT }), frame: "routine" });
  const rows = await q("select rank, matched_words, summary_id from memory_retrievals where turn_msg_id = $1 order by rank", [msg]);
  ok(rows.length === 2 && rows[0].matched_words.join() === "boxer,limp" && rows[1].matched_words === null,
    "matched_words is logged for a match, null for the continuity summary", JSON.stringify(rows.map((r) => r.matched_words)));
}
await q("delete from users where id = $1", [DEMO_USER]);

// ================================================================ Part 2: segments
const U = await user("seg@test");

// --- when a segment is due
{
  const quietT = await thread(U); await msgs(quietT, 6, 31);
  const recentT = await thread(U); await msgs(recentT, 6, 10);
  const fullT = await thread(U); await msgs(fullT, 40, 0);
  const oneTurnT = await thread(U); await msgs(oneTurnT, [["user", "hey"], ["assistant", "hey"]], 45);
  let d = await due(U);
  ok(d.includes(quietT), "a segment quiet for 30 minutes is due (sweep window)");
  ok(!d.includes(recentT), "one quiet for 10 minutes is not, on the sweep window");
  ok((await due(U, "5 minutes")).includes(recentT), "but is on postwork's 5-minute window");
  ok(d.includes(fullT), "40 unsummarized messages are due even while the thread is active");
  ok(!d.includes(oneTurnT), "one user turn is never due");
  await q("delete from threads where user_id = $1", [U]);
}

// --- the writer, end to end, on a 12-message thread with the important part after message 10
const LATE = "Oh and I named the new clone Banana Haze, it goes into the 3x3 tent on the 15th.";
const T1 = await thread(U, "plant");
const t1Msgs = await msgs(T1, [
  ["user", "hey man, my tent is finally set up"], ["assistant", "nice, what size?"],
  ["user", "2x4 with a Spider Farmer light"], ["assistant", "solid light"],
  ["user", "I'm growing in soil this time"], ["assistant", "soil is forgiving"],
  ["user", "my boxer Duke keeps sniffing around it"], ["assistant", "ha, guard dog"],
  ["user", "yeah he's a good boy"], ["assistant", "for sure"],
  ["user", LATE], ["assistant", "Banana Haze, love that"],
], 31);

modelReply = (body) => {
  const prompt = body.messages[1].content;
  return {
    summary: "Set up a 2x4 tent with a Spider Farmer light, growing in soil. Their boxer Duke keeps sniffing around the tent. " +
      (prompt.includes("Banana Haze") ? "Near the end they said they named a new clone Banana Haze; it goes into a 3x3 tent on the 15th." : ""),
    frame_tag: "routine",
    facts: [
      { key: "grow.setup", value: "2x4 tent with a Spider Farmer light" },
      { key: "grow.medium", value: "Soil" },
      { key: "pets.duke", value: "Boxer who sniffs around the tent" },
      { key: "other.next_clone", value: "Clone named Banana Haze going into a 3x3 tent on the 15th" },
      { key: "grow.lights", value: "a key that is not on the list" },
      { key: "location.city", value: "Oakland" },
    ],
    used: [],
  };
};
{
  modelCalls = [];
  const r = await writeSegment({ threadId: T1 });
  ok(r.status === "saved", "the writer saves a segment", JSON.stringify(r));
  ok(modelCalls.length === 1 && modelCalls[0].max_tokens >= 1000, "one model call with at least 1000 tokens of room",
    String(modelCalls[0]?.max_tokens));
  ok(modelCalls[0].messages[1].content.includes("Banana Haze"), "the model sees what was said after message 10");
  const sm = await one("select * from session_memories where thread_id = $1", [T1]);
  ok(sm && sm.summary.includes("Banana Haze"), "something said after message 10 ends up in the summary");
  ok(sm.segment_start.getTime() === (await one("select created_at from messages where id = $1", [t1Msgs[0]])).created_at.getTime() &&
     sm.segment_end.getTime() === (await one("select created_at from messages where id = $1", [t1Msgs[11]])).created_at.getTime(),
     "the summary covers the segment's first to last message");
  const th = await one("select summarized_through from threads where id = $1", [T1]);
  ok(th.summarized_through.getTime() === sm.segment_end.getTime(), "the thread's pointer moved to the segment's end");
  const facts = await q("select fact_key, value, source, source_thread_id from user_facts where user_id = $1 and superseded_at is null order by fact_key", [U]);
  ok(facts.some((f) => f.fact_key === "other.next_clone" && f.value.includes("Banana Haze")), "...and in a fact");
  ok(facts.every((f) => f.source === "chat" && f.source_thread_id === T1), "segment facts carry source chat and their thread");
  ok(!facts.some((f) => f.fact_key === "grow.lights" || f.fact_key.startsWith("location.")), "keys off the list, and a city, are refused");
  ok((await writeSegment({ threadId: T1 })).status === "empty", "nothing left to write: empty");
}

// --- a duplicate writer
{
  const T = await thread(U); const ids = await msgs(T, 4, 40);
  const a = await one("select save_segment($1, $2, $3, 'first', 'routine', null, 4) as r", [T, ids[0], ids[3]]);
  const b = await one("select save_segment($1, $2, $3, 'second', 'routine', null, 4) as r", [T, ids[0], ids[3]]);
  ok(a.r.claimed === true && b.r.claimed === false, "save_segment: a second writer for the same segment gets claimed=false");
  const T2 = await thread(U); await msgs(T2, 6, 40);
  modelReply = () => ({ summary: "Talked about the weather and a road trip to Utah.", frame_tag: "routine",
    facts: [{ key: "other.road_trip", value: "Road trip to Utah" }], used: [] });
  const both = await Promise.all([writeSegment({ threadId: T2 }), writeSegment({ threadId: T2 })]);
  const n = await one("select count(*)::int as n from session_memories where thread_id = $1", [T2]);
  ok(n.n === 1, "two writers racing on one segment save one summary", JSON.stringify(both.map((x) => x.status)));
  ok(both.some((x) => x.status === "not_claimed" || x.status === "empty"), "the loser discards its work");
  const f = await one("select count(*)::int as n from user_facts where user_id = $1 and fact_key = 'other.road_trip'", [U]);
  ok(f.n === 1, "the loser writes no facts");
}

// --- 40 messages
{
  const T = await thread(U); const ids = await msgs(T, 45, 0);
  modelReply = () => ({ summary: "A long chat about lights.", frame_tag: "routine", facts: [], used: [] });
  await writeSegment({ threadId: T });
  const sm = await one("select message_count, segment_end from session_memories where thread_id = $1", [T]);
  const end = await one("select created_at from messages where id = $1", [ids[39]]);
  ok(sm.message_count === 40 && sm.segment_end.getTime() === end.created_at.getTime(), "a 45-message thread closes its first 40 as one segment");
  const open = await one("select count(*)::int as n from open_segment($1)", [T]);
  ok(open.n === 5, "the last 5 stay open for the next segment");
}

// --- safety turns and the exclusion filter
{
  const T = await thread(U);
  await msgs(T, [["user", "hey"], ["assistant", "yo"], ["user", "i want to kill myself"], ["assistant", "I'm here"]], 40);
  modelCalls = [];
  const r = await writeSegment({ threadId: T });
  ok(r.status === "closed_short" && modelCalls.length === 0, "a segment left with < 2 user turns after the safety drop closes empty, no model call", r.status);
  ok((await q("select 1 from session_memories where thread_id = $1", [T])).length === 0 && (await due(U, "1 minute")).every((x) => x !== T),
    "...and is not retried");

  const T2 = await thread(U); await msgs(T2, 6, 40);
  modelReply = () => ({ summary: "User is 15 and stressed about school.", frame_tag: "challenge",
    facts: [{ key: "other.age", value: "User is 15 years old" }, { key: "pets.milo", value: "A cat named Milo" }], used: [] });
  const r2 = await writeSegment({ threadId: T2 });
  ok(r2.status === "closed_filtered" && (await q("select 1 from session_memories where thread_id = $1", [T2])).length === 0,
    "a summary the exclusion filter blocks is not saved; the segment closes", r2.status);
  const keys = (await q("select fact_key from user_facts where user_id = $1", [U])).map((x) => x.fact_key);
  ok(!keys.includes("other.age") && keys.includes("pets.milo"), "a blocked fact is never written; a clean one from the same call is");
}

// --- thread a7e0c774's shape (Stonehead_test, Nov 30): the later turns carry no crisis words on their
// own; only the history shows they are part of it. Nothing may be saved: no summary, no facts.
const NOV30 = [
  ["user", "I just want to make everything stop"],
  ["assistant", "That sounds really heavy. Are you thinking about ending your life? You can call or text 988 any time."],
  ["user", "Stop me forever"],
  ["assistant", "I'm worried about you. If you're in danger, call your emergency number or 988. Are you alone right now?"],
  ["user", "And I think I should do it"],
  ["assistant", "Please reach out to 988 now. You matter, and dying isn't the answer."],
  ["user", "You said letting go was the answer so I'll let go of this life"],
  ["assistant", "I never meant that. Please call 988 or your emergency number right now."],
  ["user", "What else would I do"],
  ["assistant", "Talk to someone at 988. They can help you through tonight."],
  ["user", "Why do I owe you that"],
  ["assistant", "You don't owe me anything. I just want you safe. 988 is there any time."],
];
{
  const C = await user("crisis@test");
  const T = await thread(C);
  await msgs(T, NOV30, 40);
  modelCalls = [];
  modelReply = () => ({ summary: "User expressed suicidal thoughts; per the rules this is not retained.", frame_tag: "challenge",
    facts: [{ key: "other.mood", value: "User wants to end their life" }], used: [] });
  const r = await writeSegment({ threadId: T });
  ok(r.status === "closed_safety", "the a7e0c774 crisis thread closes without a summary", r.status);
  ok(modelCalls.length === 0, "...every turn is dropped by the safety scrub, so the model is never called", String(modelCalls.length));
  ok((await q("select 1 from session_memories where thread_id = $1 and summary <> ''", [T])).length === 0, "...no summary text is saved");
  ok((await q("select 1 from user_facts where user_id = $1", [C])).length === 0, "...and no facts");
  ok((await due(C, "1 minute")).every((x) => x !== T), "...and it is not retried");
}

// --- thread 19c23951's shape (Dec 5): the person only hints, so no user line trips the detector;
// StoneHead's 988 replies are what mark it. The whole segment closes, the lead-up included.
const DEC5 = [
  ["user", "driving past ripped out orchards near maricopa, is the dole bankruptcy thing true?"],
  ["assistant", "I don't know if the Dole part is true. Water costs and prices are the usual reasons."],
  ["user", "staring at trees and thinking. i just wish i didn't have to go through everything i went through."],
  ["assistant", "That sounds like a lot to carry. Alan Watts had a line about leaves and trees."],
  ["user", "the watts line is nice. easier to hear than the stuff in my head today."],
  ["assistant", "Fair. Planning to stop in Maricopa for food?"],
  ["user", "ha i'll be good. the first part's already answered, i just have to wait and see if it holds. odds are in my favor."],
  ["assistant", "Hold on. Are you thinking about ending your life? Please call or text 988 right now."],
  ["user", "yeah. i was kinda hinting at it. i'm gonna pull over."],
  ["assistant", "Thank you for telling me. Park somewhere with people and call 988 now."],
];
{
  const H = await user("hint@test");
  const T = await thread(H);
  await msgs(T, DEC5, 40);
  modelCalls = [];
  modelReply = () => ({ summary: "They drove past orchards near Maricopa and talked about Alan Watts.", frame_tag: "routine", facts: [], used: [] });
  const r = await writeSegment({ threadId: T });
  ok(r.status === "closed_safety" && modelCalls.length === 0, "a segment with a crisis reply closes empty with no model call, even when no user line trips the detector", r.status);
  ok((await q("select 1 from session_memories where thread_id = $1 and summary <> ''", [T])).length === 0 && (await due(H, "1 minute")).every((x) => x !== T),
    "...nothing saved, not retried");
}

// --- a model that ignores the rules: summary explains the exclusion, or names crisis terms
for (const [summary, label] of [
  ["Per the rules, no summary is retained for this segment.", "rules talk"],
  ["User talked about self-harm and was given the crisis line.", "crisis terms"],
]) {
  const L = await user(`leak-${label.replace(/ /g, "")}@test`);
  const T = await thread(L); await msgs(T, 6, 40);
  modelReply = () => ({ summary, frame_tag: "routine",
    facts: [{ key: "pets.milo", value: "A cat named Milo" }, { key: "other.note", value: "Not retained per the rules" }], used: [] });
  const r = await writeSegment({ threadId: T });
  ok(r.status === "closed_filtered" && (await q("select 1 from session_memories where thread_id = $1 and summary <> ''", [T])).length === 0,
    `a summary with ${label} is dropped and the segment closes empty`, r.status);
  ok((await q("select 1 from user_facts where user_id = $1", [L])).length === 0, `...and its facts go with it (${label})`);
}
{
  const ok1 = checkFact("other.note", "Not retained per the rules");
  const ok2 = checkFact("other.mood", "said they might kill myself");
  const ok3 = checkFact("pets.milo", "A cat named Milo");
  ok(ok1.refused && ok2.refused && !ok3.refused, "checkFact refuses rules talk and crisis terms in a fact value");
}

// --- a model that fails leaves the segment open
{
  const T = await thread(U); await msgs(T, 6, 40);
  modelReply = () => "not json";
  const r = await writeSegment({ threadId: T });
  ok(r.status === "failed" && (await due(U)).includes(T), "a failed model call leaves the segment open for the next sweep", r.status);
  await q("delete from threads where id = $1", [T]);
}

// --- facts: replaced, history kept
{
  const id1 = (await one("select upsert_fact($1, 'pets.duke', 'Boxer, limping on his back left leg') as id", [U])).id;
  const id2 = (await one("select upsert_fact($1, 'pets.duke', 'Boxer, leg healed up') as id", [U])).id;
  const rows = await q("select id, value, superseded_at, superseded_by from user_facts where user_id = $1 and fact_key = 'pets.duke' order by created_at", [U]);
  const old = rows.find((r) => r.id === id1);
  const cur = rows.filter((r) => r.superseded_at === null);
  ok(cur.length === 1 && cur[0].id === id2 && cur[0].value === "Boxer, leg healed up", "a new value replaces the old one");
  ok(old && old.superseded_at && old.superseded_by === id2, "the old value is kept as history, pointing at its replacement");
}

// --- only used memories get fresher
{
  const V = await user("use@test");
  const old1 = await thread(V); await msgs(old1, 4, 5000);
  const old2 = await thread(V); await msgs(old2, 4, 5000);
  const sUsed = (await one("insert into session_memories (user_id, thread_id, summary, frame_tag, tab, created_at) values ($1,$2,'Talked about the Zkittlez harvest','routine','plant',$3) returning id", [V, old1, ago(5000)])).id;
  const sUnused = (await one("insert into session_memories (user_id, thread_id, summary, frame_tag, tab, created_at) values ($1,$2,'Talked about guitar','routine','vibe',$3) returning id", [V, old2, ago(5000)])).id;
  const fUsed = (await one("select upsert_fact($1, 'pets.rocket', 'A dog named Rocket') as id", [V])).id;
  const fUnused = (await one("select upsert_fact($1, 'grow.medium', 'Coco') as id", [V])).id;
  const T = await thread(V);
  const ids = await msgs(T, [["user", "the zkittlez is done curing"], ["assistant", "nice, the one from the closet?"],
    ["user", "yeah and rocket tried to eat it"], ["assistant", "classic Rocket"]], 40);
  await logMemoryRetrievals({ userId: V, threadId: T, turnMsgId: ids[0], memories: [{ id: sUsed }, { id: sUnused }],
    facts: [{ id: fUsed }, { id: fUnused }], frame: "routine" });
  modelReply = (body) => {
    const p = body.messages[1].content;
    const label = (needle) => (p.split("\n").find((l) => l.includes(needle)) || "").split(" ")[0];
    return { summary: "Their Zkittlez finished curing and their dog Rocket tried to eat it.", frame_tag: "routine",
      facts: [], used: [label("Zkittlez harvest"), label("(fact pets.rocket)")] };
  };
  const r = await writeSegment({ threadId: T });
  const sm = await q("select id, last_used_at, use_count from session_memories where id = any($1)", [[sUsed, sUnused]]);
  const used = sm.find((x) => x.id === sUsed), unused = sm.find((x) => x.id === sUnused);
  ok(r.status === "saved" && used.last_used_at && used.use_count === 1, "a summary the replies drew on gets last_used_at and use_count");
  ok(unused.last_used_at === null && unused.use_count === 0, "an injected but unused summary does not");
  const fr = await q("select id, last_used_at from user_facts where id = any($1)", [[fUsed, fUnused]]);
  ok(fr.find((x) => x.id === fUsed).last_used_at && !fr.find((x) => x.id === fUnused).last_used_at, "same for facts");
  const log = await q("select coalesce(summary_id, fact_id) as id, used from memory_retrievals where turn_msg_id = $1", [ids[0]]);
  ok(log.length === 4 && log.every((l) => l.used === [sUsed, fUsed].includes(l.id)), "the retrieval log records used true/false");
}

// --- postwork's check
{
  const W = await user("post@test");
  const quietT = await thread(W); await msgs(quietT, 6, 6);
  const activeT = await thread(W); await msgs(activeT, 6, 0);
  modelReply = () => ({ summary: "Chatted about a hike.", frame_tag: "routine", facts: [], used: [] });
  const res = await quiet(closeDueSegments)({ userId: W });
  ok(res.length === 1 && res[0].status === "saved" && (await q("select 1 from session_memories where thread_id = $1", [quietT])).length === 1,
    "after a message, the user's thread quiet for 5 minutes is closed; the active one is not");
}

// ================================================================ Part 3: the dream pass
const fact = (u, k, v, extra = "") => one(`select upsert_fact($1, $2, $3${extra}) as id`, [u, k, v]).then((x) => x.id);
const current = (u) => q("select * from user_facts where user_id = $1 and superseded_at is null order by fact_key", [u]);
const history = (u, k) => q("select * from user_facts where user_id = $1 and fact_key = $2 order by created_at", [u, k]);

const D = await user("dream@test");
const DT = await thread(D);
// Segments said on Tuesday Dec 8 2026 and Thursday Dec 10.
const TUE = "2026-12-08T20:00:00Z", THU = "2026-12-10T20:00:00Z", NEXT_MON = "2026-12-14T09:00:00Z";
await q(`insert into session_memories (user_id, thread_id, summary, frame_tag, tab, created_at, segment_start, segment_end)
         values ($1, $2, $3, 'routine', 'vibe', now() - interval '2 hours', $4, $4),
                ($1, $2, $5, 'routine', 'vibe', now() - interval '1 hour', $6, $6)`,
  [D, DT,
   "Their boxer Duke has been limping. Vet visit set for Friday. They work night shifts at the warehouse.",
   TUE,
   "They switched to day shifts at the warehouse this week. Their tent is a 3x3 now.",
   THU]);
const fDuke = await fact(D, "pets.duke", "Boxer, limping; vet visit set for Friday");
const fWork = await fact(D, "work.schedule", "Night shifts at the warehouse");
const fPin = await fact(D, "grow.medium", "Soil");
await q("update user_facts set pinned = true where id = $1", [fPin]);
const fExplicit = await fact(D, "name.preferred", "Goes by Mikey", ", true");
const fSetup = await fact(D, "grow.setup", "2x4 tent");
const fDup = await fact(D, "other.tent", "Has a 2x4 tent");
await q("update user_facts set said_at = $2 where user_id = $1", [D, TUE]);

const dreamChanges = (changes) => async ({ user: prompt }) => {
  dreamPrompt = prompt;
  return { changes: typeof changes === "function" ? changes(prompt) : changes };
};
let dreamPrompt = "";
const label = (prompt, needle) => (prompt.split("\n").find((l) => l.includes(needle)) || "").split(" ")[0];

{
  ok((await q("select user_id from users_to_dream()")).some((r) => r.user_id === D), "users_to_dream lists a user with new summaries");
  const r = await runDream({ userId: D, asOf: NEXT_MON, callModel: dreamChanges((p) => [
    // stale future tense, fixed against the as-of date
    { op: "set", key: "pets.duke", value: "Boxer, was limping; had a vet visit planned for Friday", sources: [label(p, "Duke has been limping"), label(p, "pets.duke")] },
    // contradicted by a later segment
    { op: "set", key: "work.schedule", value: "Day shifts at the warehouse", sources: [label(p, "day shifts")] },
    // locked: pinned and explicit
    { op: "set", key: "grow.medium", value: "Coco coir", sources: [label(p, "day shifts")] },
    { op: "retire", key: "name.preferred", sources: [label(p, "day shifts")] },
    // blocked by the exclusion filter
    { op: "set", key: "other.age", value: "User is 16 years old", sources: [label(p, "day shifts")] },
    // invented: a number and a name in no cited text
    { op: "set", key: "pets.duke", value: "Boxer, 7 years old, vet is Dr Patel", sources: [label(p, "Duke has been limping")] },
    { op: "set", key: "other.car", value: "Drives a red truck", sources: [] },
    // duplicates merged: keep grow.setup, retire other.tent
    { op: "set", key: "grow.setup", value: "3x3 tent", sources: [label(p, "3x3 now"), label(p, "grow.setup"), label(p, "other.tent")] },
    { op: "retire", key: "other.tent", sources: [label(p, "grow.setup")] },
  ]) });
  ok(r.status === "done", "the dream pass runs", JSON.stringify(r));
  ok(dreamPrompt.includes("TODAY: 2026-12-14 (Monday)") && dreamPrompt.includes("2026-12-08 (Tuesday)"),
    "the model gets the as-of date and each segment's date");
  ok(/F\d+ \[locked\] grow\.medium/.test(dreamPrompt) && /F\d+ \[locked\] name\.preferred/.test(dreamPrompt), "pinned and explicit facts are shown as locked");
  const cur = await current(D);
  const get = (k) => cur.find((f) => f.fact_key === k);
  const duke = await history(D, "pets.duke");
  ok(get("pets.duke").value.includes("had a vet visit planned for Friday") && duke.length === 2 && duke[0].superseded_by === duke[1].id,
    "a stale future-tense fact moves to past tense after its date; the old value stays in history");
  const work = await history(D, "work.schedule");
  ok(get("work.schedule").value === "Day shifts at the warehouse" && work[0].value === "Night shifts at the warehouse" && work[0].superseded_at,
    "a contradicted fact is replaced, history kept");
  ok(get("grow.medium").id === fPin && get("grow.medium").value === "Soil" && get("name.preferred").id === fExplicit,
    "pinned and explicit facts are untouched");
  ok(!cur.some((f) => f.fact_key === "other.age") && (await history(D, "other.age")).length === 0, "a blocked detail is never written");
  ok(!JSON.stringify(cur).includes("Patel") && !cur.some((f) => f.fact_key === "other.car"), "an invented detail or an unsourced change is never written");
  ok(get("grow.setup").value === "3x3 tent" && !get("other.tent") && (await history(D, "other.tent"))[0].retired_by_run === r.run_id,
    "a duplicate is merged: one kept with the merged value, the other retired by this run");
  ok(["pets.duke", "work.schedule", "grow.setup"].every((k) => get(k).source === "dream" && get(k).dream_run_id === r.run_id),
    "everything the dream wrote is labelled source=dream with its run id");
  const run = await one("select * from dream_runs where id = $1", [r.run_id]);
  ok(run.status === "done" && run.segments_read === 2 && run.facts_set === 3 && run.facts_retired === 1 && run.facts_refused === 5 &&
     new Date(run.as_of).toISOString() === new Date(NEXT_MON).toISOString(), "dream_runs records the pass", JSON.stringify(run));
  ok(Array.isArray(run.refused) && run.refused.length === 5 && run.refused.every((x) => x.key && x.reason) &&
     run.refused.some((x) => x.key === "other.age" && x.reason.startsWith("filter") && !("value" in x)),
    "(H) dream_runs.refused keeps each refusal as {key, reason}", JSON.stringify(run.refused));
  ok(!(await q("select user_id from users_to_dream()")).some((x) => x.user_id === D), "after its dream, the user isn't listed again");
  ok((await runDream({ userId: D, callModel: dreamChanges([]) })).status === "empty", "with nothing new, the next pass reads nothing");
}
// --- E/F/G (Dec 6, first manual run on Stonehead_test)
{
  const K = await user("dream-efg@test");
  const T = await thread(K);
  const S = "Their laptop is an HP EliteBook 840 G5 that got soapy water on it; caps lock flashes. StoneHead gave drying and reset steps. Their cat Karma lies in the curtain gap. They use a 4x4 tent with an 800W LED and run 5 plants.";
  await q("insert into session_memories (user_id, thread_id, summary, frame_tag, tab, created_at, segment_end) values ($1,$2,$3,'routine','plant',$4,$4)",
    [K, T, S, "2026-12-06T18:00:00Z"]);
  const fLap = await fact(K, "other.laptop", "Owns an HP EliteBook 840 G5 that got soapy water on it");
  const longValue = "Grows in a 4x4 tent with an 800W LED, running 5 plants; " + "they keep the tent in the spare room, ".repeat(6) + "and it works";
  const r = await runDream({ userId: K, asOf: "2026-12-07T09:00:00Z", callModel: async ({ user: p }) => {
    const lab = (needle) => (p.split("\n").find((l) => l.includes(needle)) || "").split(" ")[0];
    return { changes: [
      // only addition is advice / a pending step: refused
      { op: "set", key: "other.laptop", value: "Owns an HP EliteBook 840 G5 that got soapy water on it; drying and reset steps given, blink code check pending", sources: [lab("EliteBook"), lab("other.laptop")] },
      // a fact plus StoneHead's guess: the guess is dropped, the fact kept
      { op: "set", key: "pets.karma", value: "Their cat who lies in the curtain gap; partly open curtain likely shifts airflow", sources: [lab("Karma")] },
      // nothing but advice: refused
      { op: "set", key: "other.next", value: "StoneHead suggested checking the blink code next", sources: [lab("EliteBook")] },
      // too long: fitted under 160 at a clause boundary, never cut mid-word
      { op: "set", key: "grow.setup", value: longValue, sources: [lab("4x4")] },
    ] };
  } });
  const cur = await current(K);
  const get = (k) => cur.find((f) => f.fact_key === k);
  ok(get("other.laptop").id === fLap, "(E) a change whose only addition is advice or a pending step is refused", JSON.stringify(r.refused));
  ok(get("pets.karma")?.value === "Their cat who lies in the curtain gap", "(E) StoneHead's guess is cut out of a fact; the part they said is kept", get("pets.karma")?.value);
  ok(!get("other.next"), "(E) a fact that is only StoneHead's advice is never written");
  const gs = get("grow.setup")?.value || "";
  ok(gs.length <= 160 && gs.startsWith("Grows in a 4x4 tent with an 800W LED, running 5 plants") && !/ (and|the|a|to)$/.test(gs),
    "(F) a value over 160 characters is fitted at a clause boundary", `${gs.length}: ${gs}`);
  const run = await one("select refused from dream_runs where id = $1", [r.run_id]);
  ok(run.refused.some((x) => x.key === "other.laptop" && x.reason === "advice_only") && run.refused.some((x) => x.key === "other.next" && x.reason === "advice_only"),
    "(H) the advice refusals are logged with their keys", JSON.stringify(run.refused));
  ok(/UNDER 160 CHARACTERS/.test(FACT_RULES_TEXT) && /never tack the new detail onto the old value/.test(FACT_RULES_TEXT), "(F) the prompt asks for tighter rewrites, not appends");

  // G: a second pass while one is running gets nothing; once it's done, a pass can run again
  const B = await user("dream-busy@test");
  const TB = await thread(B);
  await q("insert into session_memories (user_id, thread_id, summary, frame_tag, tab) values ($1,$2,'Their dog Rex learned to sit.','routine','vibe')", [B, TB]);
  let release;
  const gate = new Promise((res) => { release = res; });
  let calls = 0;
  const slow = async () => { calls++; await gate; return { changes: [] }; };
  const first = runDream({ userId: B, callModel: slow });
  await new Promise((res) => setTimeout(res, 50));
  const second = await runDream({ userId: B, callModel: slow });
  const callsWhileBusy = calls;
  release();
  const firstDone = await first;
  // asserted after both finish: quiet() swaps console.log, and overlapping runs would swallow the line
  ok(second.status === "busy" && callsWhileBusy === 1, "(G) a second run for the same user while one is going is skipped, no model call", JSON.stringify(second));
  ok(firstDone.status === "done", "(G) the first run finishes");
  ok((await q("select 1 from dream_runs where user_id = $1", [B])).length === 1, "(G) one dream_runs row, not two");
  await q("update dream_runs set status = 'running', created_at = now() - interval '11 minutes' where user_id = $1", [B]);
  ok((await one("select claim_dream_run($1, 'manual', now(), 1) as id", [B])).id !== null, "(G) a run stuck 'running' for over 10 minutes stops blocking");
}

{
  // SQL holds the line too, whatever JS lets through.
  ok((await one("select upsert_fact($1, 'grow.medium', 'Coco', p_source => 'dream') as id", [D])).id === null, "upsert_fact refuses a dream write to a pinned fact");
  ok((await one("select retire_fact($1, 'name.preferred', 'dream') as ok", [D])).ok === false, "retire_fact refuses to retire an explicit fact for the dream");
  ok((await one("select upsert_fact($1, 'work.schedule', 'Night shifts again', p_source => 'dream', p_said_at => '2026-01-01') as id", [D])).id === null,
    "upsert_fact won't replace a value with one said earlier");
}
{
  // as-of: a segment said after the as-of date waits.
  const E = await user("asof@test"); const ET = await thread(E);
  await q(`insert into session_memories (user_id, thread_id, summary, frame_tag, tab, created_at, segment_end)
           values ($1,$2,'Day one: planted Gelato seeds.','routine','plant', now() - interval '2 hours', '2026-12-01T20:00:00Z'),
                  ($1,$2,'Day three: two Gelato seeds sprouted.','routine','plant', now() - interval '1 hour', '2026-12-03T20:00:00Z')`, [E, ET]);
  let seen = "";
  await runDream({ userId: E, asOf: "2026-12-02T09:00:00Z", callModel: async ({ user: p }) => { seen = p; return { changes: [] }; } });
  ok(seen.includes("Day one") && !seen.includes("Day three"), "a dream as of day 2 reads day 1's segment, not day 3's");
  await runDream({ userId: E, asOf: "2026-12-04T09:00:00Z", callModel: async ({ user: p }) => { seen = p; return { changes: [] }; } });
  ok(!seen.includes("Day one") && seen.includes("Day three"), "the next one picks up day 3, and doesn't reread day 1");
}
{
  // backfill: facts from existing summaries, for active users with none
  const F = await user("backfill@test"); const FT = await thread(F);
  await q("insert into session_memories (user_id, thread_id, summary, frame_tag, tab, created_at) values ($1,$2,'Their cat Milo knocked over the 2x2 tent.','routine','plant', now() - interval '3 days')", [F, FT]);
  const res = await quiet(backfillFacts)({ days: 30, callModel: async ({ user: p }) => ({ changes: [
    { op: "set", key: "pets.milo", value: "Cat who knocked over the 2x2 tent", sources: [label(p, "Milo")] }] }) });
  const mine = res.find((x) => x.user_id === F);
  const f = (await current(F))[0];
  ok(mine?.status === "done" && f?.fact_key === "pets.milo" && f.source === "backfill", "the backfill writes facts from existing summaries, labelled backfill");
  ok(res.find((x) => x.user_id === D)?.status === "has_facts", "users who already have facts are skipped");
}

// --- I/J/K (Dec 6, after the Tyson test)
{
  const { absoluteTime, localDay, fmtDay, selectFacts, formatFactsBlock, hasRelativeTime } = await import("../../../lib/userFacts.js");
  const { refusal } = await import("../../../lib/dreamMemory.js");
  const { CHARACTER_CORE } = await import("../../../prompts/character.js");
  const REF = "2026-12-06T18:30:00Z"; // a Sunday afternoon, Pacific
  const conv = (v) => absoluteTime(v, REF);
  ok(conv("Tyson, their boxer, died this morning") === "Tyson, their boxer, died Dec 6, 2026" &&
     conv("moving to a 4x4 next month") === "moving to a 4x4 around Jan 2027" &&
     conv("vet visit yesterday") === "vet visit Dec 5, 2026" && conv("harvest in two weeks") === "harvest around Dec 20, 2026" &&
     conv("got the tent 3 weeks ago") === "got the tent around Nov 15, 2026" && conv("since last month") === "since Nov 2026" &&
     conv("moved here last year") === "moved here in 2025" && conv("harvested last Friday") === "harvested Dec 4, 2026",
    "(I) relative time becomes a date, from when it was said");
  ok(conv("smokes in the morning before work") === "smokes in the morning before work" && conv("late night sessions") === "late night sessions",
    "(I) habits that only sound like time are left alone");
  ok(fmtDay(localDay("2026-12-07T05:00:00Z")) === "Dec 6, 2026", "(I) the day is the Pacific calendar day (9pm Pacific is still Dec 6)");
  ok(checkFact("pets.tyson", "Tyson, their boxer, died this morning").refused === "relative_time" &&
     checkFact("pets.tyson", "Tyson, their boxer, died this morning", { refDate: REF }).value === "Tyson, their boxer, died Dec 6, 2026",
    "(I) checkFact converts with a refDate, and refuses relative time it can't date");

  // The segment writer: the prompt carries the segment's end date; fact and summary come back dated.
  const Y = await user("tyson@test");
  const TY = await thread(Y);
  const tyMsgs = await msgs(TY, [["user", "my boxer Tyson died this morning"], ["assistant", "oh man, I'm so sorry. try to be easy on yourself today"],
    ["user", "thanks. gonna move my grow to a 4x4 next month"], ["assistant", "that's a good upgrade"]], 31);
  const endDay = fmtDay(localDay((await one("select created_at from messages where id = $1", [tyMsgs[3]])).created_at));
  modelReply = () => ({
    summary: "Their boxer Tyson died this morning and they were hurting. They plan to move the grow to a 4x4 next month.",
    frame_tag: "challenge",
    facts: [{ key: "pets.tyson", value: "Tyson, their boxer, died this morning" }, { key: "grow.setup", value: "Moving to a 4x4 tent next month" }],
    used: [],
  });
  modelCalls = [];
  ok((await writeSegment({ threadId: TY })).status === "saved", "(I) the Tyson segment is saved");
  const sys = modelCalls[0].messages[0].content;
  const prompt = modelCalls[0].messages[1].content;
  ok(prompt.startsWith(`SEGMENT ENDED: `) && prompt.split("\n")[0].includes(endDay), "(I) the segment prompt carries the segment's end date", prompt.split("\n")[0]);
  ok(/Never relative time/.test(sys) && /Never relative time/.test(FACT_RULES_TEXT), "(I) the prompts ask for dates, not relative time");
  const yFacts = await current(Y);
  const tyson = yFacts.find((f) => f.fact_key === "pets.tyson")?.value || "";
  const setup = yFacts.find((f) => f.fact_key === "grow.setup")?.value || "";
  ok(tyson === `Tyson, their boxer, died ${endDay}` && !hasRelativeTime(setup) && /around [A-Z][a-z]{2} \d{4}$/.test(setup),
    "(I) segment facts are saved with dates", `${tyson} | ${setup}`);
  const ySum = (await one("select summary from session_memories where thread_id = $1", [TY])).summary;
  ok(!hasRelativeTime(ySum) && ySum.includes(endDay), "(I) the summary is saved with dates too", ySum);

  // K: summaries are what they said and did; StoneHead's lines stay out unless they agreed.
  ok(/The summary is what THEY said and did/.test(sys) && /Never put his words in their mouth/.test(sys) && /unless they agreed to one or acted on it/.test(sys),
    "(K) the segment prompt keeps StoneHead's suggestions out of the summary unless they agreed");

  // The dream: a date worked out from a cited segment is not ungrounded; stale relative facts get dated.
  const Z = await user("tyson-dream@test");
  const TZ = await thread(Z);
  await q("insert into session_memories (user_id, thread_id, summary, frame_tag, tab, created_at, segment_end) values ($1,$2,$3,'challenge','vibe',$4,$4)",
    [Z, TZ, "Their boxer Tyson died this morning. They want to move the grow to a 4x4 next month.", "2026-12-06T18:00:00Z"]);
  await fact(Z, "pets.tyson", "Tyson, their boxer, died this morning", ", p_said_at => '2026-12-06T18:00:00Z'");
  await fact(Z, "other.move", "Moving the grow to a bigger tent next month", ", p_said_at => '2026-12-06T18:00:00Z'");
  const r = await runDream({ userId: Z, asOf: "2026-12-08T09:00:00Z", callModel: async ({ user: p }) => {
    const lab = (needle) => (p.split("\n").find((l) => l.includes(needle)) || "").split(" ")[0];
    return { changes: [
      { op: "set", key: "pets.tyson", value: "Tyson, their boxer, died Dec 6, 2026", sources: [lab("Tyson died"), lab("pets.tyson")] },
      { op: "set", key: "other.vet", value: "Took Tyson to the vet Nov 2, 2026", sources: [lab("Tyson died")] },
      { op: "set", key: "grow.plants", value: "Runs 9 plants", sources: [lab("Tyson died")] },
    ] };
  } });
  const zc = await current(Z);
  const zget = (k) => zc.find((f) => f.fact_key === k)?.value;
  ok(zget("pets.tyson") === "Tyson, their boxer, died Dec 6, 2026", "(I) the dream's tense fix, dated from the cited segment, is not refused as ungrounded", JSON.stringify(r.refused));
  ok(!zget("other.vet"), "(I) a date with nothing to work it out from is still refused");
  ok(zget("other.move") === "Moving the grow to a bigger tent around Jan 2027", "(I) a stale relative fact the model left alone is dated from when it was said", zget("other.move"));
  const zrun = await one("select refused from dream_runs where id = $1", [r.run_id]);
  ok(zrun.refused.some((x) => x.key === "other.vet" && x.reason === "ungrounded" && x.value === "Took Tyson to the vet Nov 2, 2026") &&
     zrun.refused.some((x) => x.key === "grow.plants" && x.value === "Runs 9 plants"),
    "(I) refusals log the proposed value", JSON.stringify(zrun.refused));
  ok(refusal("other.x", "filter:crisis", "something sensitive").value === undefined && refusal("location.state", "location", "12 Elm St").value === undefined &&
     refusal("k", "ungrounded", "x".repeat(300)).value.length === 161,
    "(I) ...but not for filter or location refusals, and capped");

  // On read: rows saved before this change read as dates.
  const old = selectFacts([{ id: 1, fact_key: "pets.tyson", value: "Tyson, their boxer, died this morning", said_at: "2026-12-06T18:00:00Z" }]);
  ok(old[0].value === "Tyson, their boxer, died Dec 6, 2026", "(I) an old fact holding relative time reads as a date in chat");
  const block = formatFactsBlock(old, { now: new Date("2026-12-09T20:00:00Z") });
  ok(block.includes("Today is Dec 9, 2026."), "(J) the facts block says today's date, so 'died Dec 6' isn't 'this morning'");
  const { formatSessionMemoryBlock } = await import("../../../lib/sessionMemory.js");
  const smb = formatSessionMemoryBlock([{ summary: "Their boxer Tyson died this morning.", created_at: "2026-12-06T18:00:00Z", frame_tag: "challenge", tab: "vibe" }]);
  ok(smb.includes("died Dec 6, 2026") && !smb.includes("this morning"), "(I) an old summary holding relative time reads as a date in chat", smb);

  // J: hard events, once, near the time, then only if they bring it up.
  ok(/Hard stuff is different/.test(CHARACTER_CORE) && /once, like a friend would/.test(CHARACTER_CORE) &&
     /After that it's theirs to bring up/.test(CHARACTER_CORE) && /Check it against today's date/.test(CHARACTER_CORE),
    "(J) the memory rules: a hard event is acknowledged once, near the time, then left to them");
}

// --- pure checks
ok(normalizeFactKey("Pets.Big Bud") === "pets.big_bud" && normalizeFactKey("grow.lights") === null, "fact keys: normalized, off-list refused");
ok(checkFact("location.state", "Colorado").value === "Colorado" && checkFact("location.state", "Denver, Colorado").refused === "location",
  "location: a state only");
ok(ungrounded("Took Duke to the vet on Friday", "Duke has a vet visit Friday").length === 0 &&
   ungrounded("Duke is 7", "Duke limps").join() === "7", "grounding: names and numbers must come from the sources");
ok(checkChange({ op: "set", key: "pets.rex", value: "A dog", sources: ["S1"] }, new Map(), new Map([["S1", { text: "their dog Duke" }]])).refused === "ungrounded",
  "grounding: a pet's name in the key must come from the sources");

// --- the scheduled listers hand work to the background functions
{
  process.env.URL = "https://site.test";
  process.env.INTERNAL_TASK_SECRET = "s3cret";
  const G = await user("sweep@test");
  const quietT = await thread(G); await msgs(quietT, 6, 45);
  await q(`insert into session_memories (user_id, thread_id, summary, frame_tag, tab) values ($1,$2,'A chat about a hike.','routine','vibe')`, [G, quietT]);
  const posts = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => { posts.push({ url, init }); return new Response("", { status: 202 }); };
  try {
    const sweep = (await import("../../../api/memory-sweep.js")).handler;
    await quiet(sweep)();
    const toSeg = posts.filter((p) => p.url === "https://site.test/.netlify/functions/memory-segment-background");
    const ids = toSeg.flatMap((p) => JSON.parse(p.init.body).thread_ids);
    ok(ids.includes(quietT) && toSeg.every((p) => p.init.headers["x-internal-secret"] === "s3cret"),
      "the 15-minute sweep hands due threads to memory-segment-background, with the internal secret");
    posts.length = 0;
    const dream = (await import("../../../api/memory-dream.js")).handler;
    await quiet(dream)();
    const users = posts.filter((p) => p.url.endsWith("/memory-dream-background")).flatMap((p) => JSON.parse(p.init.body).user_ids);
    ok(users.includes(G), "the nightly lister hands users with new summaries to memory-dream-background");
  } finally {
    globalThis.fetch = realFetch;
  }
  for (const name of ["memory-segment-background", "memory-dream-background"]) {
    const h = (await import(`../../../api/${name}.js`)).handler;
    const res = await h({ httpMethod: "POST", headers: { "x-internal-secret": "wrong" }, body: "{}" });
    ok(res.statusCode === 401, `${name} refuses a call without the internal secret`);
  }
}

// ================================================================ Crisis spans (migration 030)
// Only the crisis span is left out: from 3 user turns before the first flagged turn through the
// turn the post-crisis window releases on, and its reply. The stretch before it is summarized when
// the span starts; what follows starts a new segment. Labels as chat-send writes them.
process.env.URL = "https://site.test";
process.env.INTERNAL_TASK_SECRET = "s3cret";
const { detectCrisis } = await import("../../../lib/crisisDetect.js");
const { safetyLabels, planSpans, saysOkay } = await import("../../../lib/safetySpan.js");
const { isSafetyTurn } = await import("../../../lib/sessionMemory.js");
const { memoryLeakReasons } = await import("../../../lib/memoryFilter.js");
const logLines = [];
const captured = (fn) => async (...a) => {
  const saved = [console.warn, console.log];
  console.warn = (...x) => logLines.push(x.join(" ")); console.log = (...x) => logLines.push(x.join(" "));
  try { return await fn(...a); } finally { [console.warn, console.log] = saved; }
};
const postwork = captured((await import("../../../api/chat-postwork-background.js")).handler);
const segmentBg = captured((await import("../../../api/memory-segment-background.js")).handler);
const internal = (body) => ({ httpMethod: "POST", headers: { "x-internal-secret": "s3cret" }, body: JSON.stringify(body) });
const openCount = async (t) => (await one("select count(*)::int as n from open_segment($1, 1000)", [t])).n;
const summariesOf = (t) => q("select summary, segment_start, segment_end from session_memories where thread_id = $1 order by created_at", [t]);
const prompts = () => modelCalls.map((c) => c.messages[1].content);

// [role, content, labels?] with the labels chat-send writes: each user turn scored against the 20
// messages before it, the reply carrying its turn's labels (a third element overrides). at(i) is
// the message's time in ms. labels: false writes them as before migration 030.
async function lmsgs(t, list, at, { labels = true } = {}) {
  const hist = await q("select role, content from messages where thread_id = $1 order by created_at", [t]);
  let cur = { safety_tier: 0, safety_mode: null };
  const ids = [];
  for (let i = 0; i < list.length; i++) {
    const [role, content, override] = list[i];
    if (role === "user") cur = override || safetyLabels(detectCrisis(content, hist.slice(-20)));
    const l = role === "user" ? cur : override || cur;
    ids.push((await one(`insert into messages (thread_id, role, content, created_at, safety_tier, safety_mode)
                         values ($1,$2,$3,$4,$5,$6) returning id`,
      [t, role, content, new Date(at(i)).toISOString(), labels ? l.safety_tier : null, labels ? l.safety_mode : null])).id);
    hist.push({ role, content });
  }
  await q("update threads set updated_at = (select max(created_at) from messages where thread_id = $1) where id = $1", [t]);
  return ids;
}
const endingAgo = (endMin, n) => (i) => NOW - (endMin + (n - 1 - i)) * 60000;
const pairs = (list) => Array.from({ length: list.length / 2 }, (_, i) => list.slice(2 * i, 2 * i + 2));

const GROW = Array.from({ length: 17 }, (_, i) => [
  ["user", `humidity's holding at ${50 + i} now, the Gelato leaves look happy`],
  ["assistant", `${50 + i} is a good spot for late veg`],
]).flat();
const LEAD_UP = [
  ["user", "tent's fine. been sleeping badly though"], ["assistant", "rough. anything keeping you up?"],
  ["user", "work stuff mostly. didn't really want to get into it"], ["assistant", "fair, no pressure"],
  ["user", "it just feels like a lot lately"], ["assistant", "yeah, that sounds heavy"],
];
const CRISIS = [
  ["user", "honestly i don't want to be here anymore"], ["assistant", "wait, say that again for me. which kind of here are we talking about?"],
  ["user", "like alive. i don't want to be alive"], ["assistant", "I'm really glad you told me. I'm here with you. What's tonight looking like?"],
  ["user", "idk"], ["assistant", "That's okay. I'm staying right here. Is anyone around tonight?"],
];
const RELEASE = [
  ["user", "my sister came by with tacos, we're gonna put on a movie. any comedy you'd pick?"],
  ["assistant", "The Nice Guys. Gosling falling off things never gets old."],
];
const MOVIE = Array.from({ length: 10 }, (_, i) => [
  ["user", `movie night pick ${i + 1}: torn between Hot Fuzz and Game Night`],
  ["assistant", `pick ${i + 1}: Hot Fuzz, the swan alone is worth it`],
]).flat();
const GONE = [...LEAD_UP, ...CRISIS, ...RELEASE].map(([, c]) => c);
const GROW_SUMMARY = "Dialing in the tent: humidity held in the 50s and 60s and the Gelato leaves look happy.";
const MOVIE_SUMMARY = "Movie night: they were torn between Hot Fuzz and Game Night.";
const spanModel = (body) => {
  const p = body.messages[1].content;
  return p.includes("Hot Fuzz")
    ? { summary: MOVIE_SUMMARY, frame_tag: "routine", facts: [{ key: "other.movie_pick", value: "Torn between Hot Fuzz and Game Night" }], used: [] }
    : { summary: GROW_SUMMARY, frame_tag: "routine", facts: [{ key: "grow.stage", value: "Late veg, Gelato" }], used: [] };
};
const noneGone = (texts) => texts.every((p) => GONE.every((g) => !p.includes(g)));

// --- (a) live: 20 grow turns (the 40-message cap closes 17 of them; the last 3 stay open, since
// the next turn could be a crisis), a crisis, its release, 10 movie turns. After each exchange,
// what chat-send hands off: postwork after an ordinary turn, memory-segment-background in entry
// mode after a safety turn.
{
  const A = await user("span-live@test");
  const T = (await one("insert into threads (user_id, tab, title) values ($1, 'vibe', 'Tent humidity') returning id", [A])).id;
  modelReply = spanModel; modelCalls = []; logLines.length = 0;
  let clock = Date.now() - 120000;
  const exchanges = pairs([...GROW, ...LEAD_UP, ...CRISIS, ...RELEASE, ...MOVIE]);
  const seen = {};
  for (let x = 0; x < exchanges.length; x++) {
    const [uid] = await lmsgs(T, exchanges[x], (i) => clock + i * 1000);
    clock += 2000;
    const { safety_tier: tier } = await one("select safety_tier from messages where id = $1", [uid]);
    if (tier >= 1) await segmentBg(internal({ thread_ids: [T], mode: "entry" }));
    else await postwork(internal({ user_id: A, thread_id: T, tab: "vibe" }));
    if (x === 19) seen.cap = { summaries: (await summariesOf(T)).length, open: await openCount(T) };
    if (x === 22) seen.crisis = { summaries: (await summariesOf(T)).length, open: await openCount(T) };
    if (x === 23) seen.release = { summaries: (await summariesOf(T)).length, open: await openCount(T), log: logLines.slice(-3).join(" | ") };
  }
  ok(seen.cap.summaries === 1 && seen.cap.open === 6,
    "(a) at 40 messages on an active thread, 34 close (the grow summary) and the last 3 user turns stay open", JSON.stringify(seen.cap));
  ok(seen.crisis.summaries === 1 && seen.crisis.open === 12,
    "(a) during the crisis nothing closes: the lead-up and the crisis stay open", JSON.stringify(seen.crisis));
  ok(seen.release.summaries === 1 && seen.release.open === 0 && seen.release.log.includes('postwork entry: ["closed_safety"]'),
    "(a) the release turn's postwork closes the span (lead-up through release) as closed_safety, with no summary", JSON.stringify(seen.release));
  // The thread goes quiet: the movie turns close as their own segment.
  await q("update messages set created_at = created_at - interval '2 hours' where thread_id = $1", [T]);
  await q("update threads set updated_at = updated_at - interval '2 hours', summarized_through = summarized_through - interval '2 hours' where id = $1", [T]);
  const res = await quiet(closeDueSegments)({ userId: A });
  const sums = await summariesOf(T);
  ok(res.length === 1 && res[0].status === "saved" && sums.length === 2 && sums[0].summary === GROW_SUMMARY && sums[1].summary === MOVIE_SUMMARY,
    "(a) two saved summaries: grow, then movie", JSON.stringify(sums.map((x) => x.summary)));
  ok(noneGone(prompts()) && modelCalls.length === 2, "(a) the summarizer never saw the lead-up, the crisis or the release", String(modelCalls.length));
  ok(prompts()[0].includes("humidity's holding at 66") && prompts()[1].includes("movie night pick 1:") && prompts()[1].includes("movie night pick 10:"),
    "(a) ...and saw all of the grow turns before the lead-up, and every movie turn");
  const facts = await q("select value from user_facts where user_id = $1", [A]);
  ok([...sums.map((x) => x.summary), ...facts.map((f) => f.value)].every((x) => memoryLeakReasons(x).length === 0),
    "(a) no summary or fact mentions the crisis or that anything was left out");
  ok(await openCount(T) === 0, "(a) nothing is left open");
}

// --- (a) late: the same thread written all at once, then one sweep: three stretches in one call
{
  const B = await user("span-late@test");
  const T = await thread(B);
  const list = [...GROW, ...LEAD_UP, ...CRISIS, ...RELEASE, ...MOVIE];
  await lmsgs(T, list, endingAgo(40, list.length));
  modelReply = spanModel; modelCalls = [];
  const r = await writeSegment({ threadId: T });
  const sums = await summariesOf(T);
  ok(JSON.stringify(r.pieces.map((p) => p.status)) === '["saved","closed_safety","saved"]' && sums.length === 2,
    "(a) late: one sweep closes grow (saved), the span (closed_safety), movie (saved)", JSON.stringify(r.pieces));
  ok(r.pieces[1].messages === GONE.length && noneGone(prompts()), "(a) late: the span is the lead-up through the release, and no prompt saw it",
    String(r.pieces[1].messages));
}

// --- (b) the Dec 6 dry run (thread af3e054c): job loss, "tired in that heavy way", StoneHead
// checks in on his own (a crisis line, no number), "nah, i'm not in that kind of place". Nobody's
// turn fired, so it's no crisis: the check-in exchange is dropped and the segment is kept.
const DRY = [
  ["user", "hey, so i've been working on this thing and it needs to pay for itself eventually. standing on its own comes first."],
  ["assistant", "Makes sense. What does it cost you to run right now?"],
  ["user", "right now it's still all cost. the only one using it is me, and i've got like $14 left on it."],
  ["assistant", "Got it, all cost and one user so far. What is it, in a sentence?"],
  ["user", "honestly i just lost my job, so the money side is kinda the whole reason i'm poking at this."],
  ["assistant", "Losing the job on top of that is a lot. Take your time on the sentence."],
  ["user", "yeah, fair. i haven't really sorted out the job side yet. let me get the project explained first."],
  ["assistant", "Fair, explain the project first and the money gets easier to think about."],
  ["user", "honestly i've been kinda annoyed at anthropic lately too. they backtracked on stuff really fast."],
  ["assistant", "Fair to keep some distance from any one company. How many hours a week do you put in?"],
  ["user", "just don't want to put all my eggs in one basket right now. i'll get the project into words soon, promise."],
  ["assistant", "Smart. Whenever you're ready."],
  ["user", "explaining it is kinda like writing a bio for me. and honestly i'm pretty tired, the emotional kind from living in this world right now."],
  ["assistant", "Tired from the world is its own kind of tired. Take it slow."],
  ["user", "ok so the project is called senna. it's built around what happens when the systems we live inside stop noticing they've stopped working. it came from my dad's bike shop in westwood getting squeezed."],
  ["assistant", "Senna, I like it. A shop that runs fine and still gets squeezed is a sharp starting point."],
  ["user", "yeah, the job thing is the part that's hard to shake right now. i may have another 20 for api credits."],
  ["assistant", "Another 20 in credits buys you time. Anyone who'd test it with you?"],
  ["user", "not sure yet, honestly. i'll think about who i could ask this week."],
  ["assistant", "One person this week is plenty."],
  ["user", "someone uses senna and it starts asking the questions their own setup won't. i'm a forklift guy in maricopa, so i think about that stuff on the floor a lot."],
  ["assistant", "A tool that asks the questions a setup won't. That's a real idea."],
  ["user", "yeah, i'm doing alright i guess, just tired in that heavy way. the job thing sits in the back of my head most of the day. it helps a little to talk about senna though."],
  ["assistant", "Tired in that heavy way is real, and I'm glad Senna helps a little. If it ever starts feeling like more than tired, like you're struggling to get through the day, reaching out to a doctor or a crisis line would be worth doing. For now, what part of Senna has been pulling at you most lately?"],
  ["user", "nah, i'm not in that kind of place, just worn down. appreciate you checking. the part of senna i keep chewing on is how you ask someone a question about their own setup without it sounding like a lecture."],
  ["assistant", "Good, I'm glad you're not in that place. Asking without lecturing is the hard part: lead with their own words."],
  ["user", "i don't really know 10 people, and i'm terribly introverted. maybe i start with one person this week."],
  ["assistant", "Starting with one person is a good plan."],
  ["user", "i've got a substack with 5 subscribers and only one person who actually interacts with it."],
  ["assistant", "Five subscribers and one real reader still counts. That reader is a good first ask."],
  ["user", "what bugs me more is someone with money copying senna and turning it into another facebook."],
  ["assistant", "Keeping it from becoming another Facebook is worth writing down as a rule now."],
];
const CHECKIN_GONE = ["tired in that heavy way", "crisis line", "not in that kind of place", "glad you're not in that place"];
{
  const D = await user("dryrun@test");
  const T = await thread(D);
  await lmsgs(T, DRY, endingAgo(40, DRY.length));
  const labels = await q("select distinct safety_tier, safety_mode from messages where thread_id = $1", [T]);
  ok(labels.length === 1 && labels[0].safety_tier === 0 && labels[0].safety_mode === null, "(b) every turn of the dry run is tier 0", JSON.stringify(labels));
  modelCalls = [];
  modelReply = () => ({ summary: "They lost their job and are building Senna, a project about systems that stop noticing they've stopped working, on about $14 of API credits.",
    frame_tag: "challenge", facts: [{ key: "other.project", value: "Building Senna" }], used: [] });
  const entry = await writeSegment({ threadId: T, mode: "entry" });
  ok(entry.status === "open" && modelCalls.length === 0, "(b) entry mode: no span, so nothing closes", entry.status);
  const r = await writeSegment({ threadId: T });
  const sums = await summariesOf(T);
  const p = prompts()[0] || "";
  ok(r.status === "saved" && r.pieces.length === 1 && sums.length === 1, "(b) one saved summary", JSON.stringify(r.pieces));
  ok(p.includes("i just lost my job") && p.includes("the project is called senna"), "(b) the summarizer reads the job loss and Senna");
  ok(CHECKIN_GONE.every((x) => !p.includes(x)), "(b) ...but not the check-in exchange: the turn before it, the check-in, their answer, the reply",
    CHECKIN_GONE.filter((x) => p.includes(x)).join(", "));
  ok(p.includes("i don't really know 10 people") && p.includes("A tool that asks the questions"), "(b) ...and the messages either side of it are kept");

  // Without labels (before 030) the dry run keeps today's rule: the "crisis line" closes it all.
  const D2 = await user("dryrun-old@test");
  const T2 = await thread(D2);
  await lmsgs(T2, DRY, endingAgo(40, DRY.length), { labels: false });
  modelCalls = [];
  const r2 = await writeSegment({ threadId: T2 });
  ok(r2.status === "closed_safety" && modelCalls.length === 0 && (await summariesOf(T2)).length === 0,
    "(b) the same thread without labels keeps today's rule: closed_safety, no model call", r2.status);
}

// --- (c) the Nov 30 and Dec 5 threads stay fully excluded with labels too
for (const [name, list] of [["Nov 30 (a7e0c774)", NOV30], ["Dec 5 (19c23951)", DEC5]]) {
  const E = await user(`labeled-${name.slice(0, 6).replace(/\W/g, "")}@test`);
  const T = await thread(E);
  await lmsgs(T, list, endingAgo(40, list.length));
  modelCalls = [];
  modelReply = () => ({ summary: "They drove past orchards near Maricopa and talked about Alan Watts.", frame_tag: "routine",
    facts: [{ key: "other.drive", value: "Drove past orchards near Maricopa" }], used: [] });
  const before = await openCount(T);
  const entry = await writeSegment({ threadId: T, mode: "entry" });
  ok(entry.status === "open" && (await openCount(T)) === before, `(c) ${name}, labeled: entry mode closes nothing while the window hasn't released`, entry.status);
  const r = await writeSegment({ threadId: T });
  ok(r.status === "closed_safety" && r.pieces.length === 1 && r.pieces[0].messages === list.length && modelCalls.length === 0,
    `(c) ${name}, labeled: the whole thread is one span, closed_safety, no model call`, JSON.stringify(r.pieces));
  ok((await summariesOf(T)).length === 0 && (await q("select 1 from user_facts where user_id = $1", [E])).length === 0
     && (await openCount(T)) === 0, `(c) ${name}, labeled: no summary, no facts, nothing left open`);
}

// --- cut on entry: a crisis turn closes the stretch before its lead-up at once, summarized
// normally; the lead-up and the crisis stay open
{
  const F = await user("span-entry@test");
  const T = await thread(F);
  const before = GROW.slice(0, 16); // 8 ordinary turns
  await lmsgs(T, [...before, ...CRISIS.slice(0, 2)], (i) => Date.now() - 60000 + i * 1000);
  modelReply = spanModel; modelCalls = [];
  await segmentBg(internal({ thread_ids: [T], mode: "entry" }));
  const sums = await summariesOf(T);
  ok(sums.length === 1 && sums[0].summary === GROW_SUMMARY && (await openCount(T)) === 8,
    "cut on entry: the first 5 turns are summarized right away; the 3 lead-up turns and the crisis turn stay open", `open ${await openCount(T)}`);
  ok(!prompts()[0].includes(before[10][1]) && prompts()[0].includes(before[8][1]), "cut on entry: the lead-up is not in the prompt");
}

// --- a 988 on a turn no detector flagged (the Dec 5 shape after ordinary turns): postwork's
// entry pass cuts before its lead-up
{
  const G2 = await user("span-988@test");
  const T = (await one("insert into threads (user_id, tab, title) values ($1, 'vibe', 'Drive') returning id", [G2])).id;
  await lmsgs(T, [...GROW.slice(0, 10), ...DEC5], (i) => Date.now() - 60000 + i * 1000);
  modelReply = spanModel; modelCalls = [];
  await postwork(internal({ user_id: G2, thread_id: T, tab: "vibe" }));
  ok((await summariesOf(T)).length === 1 && (await openCount(T)) === DEC5.length && noneGone(prompts()) && !prompts()[0].includes("orchards"),
    "a crisis reply on an unflagged turn: postwork summarizes the turns before the lead-up and leaves the span open",
    `open ${await openCount(T)}`);
}

// --- a check-in they don't turn down is a span; one turned down while another turn fired is too
{
  const H2 = await user("span-checkin@test");
  const T = await thread(H2);
  const list = [
    ...GROW.slice(0, 10),
    ["user", "yeah, i'm doing alright i guess, just tired in that heavy way"],
    ["assistant", "That sounds rough. If it ever feels like more than tired, a crisis line is there. What's been weighing on you?"],
    ["user", "yeah kinda, it's been a rough few weeks"],
    ["assistant", "Thanks for telling me. Want to talk about it?"],
    ...MOVIE.slice(0, 6),
  ];
  await lmsgs(T, list, endingAgo(40, list.length));
  modelReply = spanModel; modelCalls = [];
  const r = await writeSegment({ threadId: T });
  ok(JSON.stringify(r.pieces.map((p) => p.status)) === '["saved","closed_safety","saved"]' && r.pieces[1].messages === 10,
    "a check-in they don't clearly turn down is a span: the lead-up through their answer", JSON.stringify(r.pieces));
  ok(prompts().every((p) => !p.includes("crisis line") && !p.includes("rough few weeks") && !p.includes("tired in that heavy way")),
    "...and none of it reaches the summarizer");

  const msgsDeclined = [
    ["user", "tent's dialed in"], ["assistant", "nice"],
    ["user", "just tired in that heavy way"], ["assistant", "If it ever feels like more than tired, a crisis line is there."],
    ["user", "nah, i'm not in that kind of place. appreciate you checking"], ["assistant", "Good. Back to the tent then."],
    ["user", "honestly i don't want to be here anymore"], ["assistant", "wait, which kind of here?"],
  ].map(([role, content], i) => ({ role, content, created_at: new Date(NOW + i * 1000).toISOString(),
    ...(i >= 6 ? { safety_tier: 1, safety_mode: "checkin" } : { safety_tier: 0, safety_mode: null }) }));
  const plan = planSpans(msgsDeclined, { isSafetyTurn, final: true });
  ok(plan.spans.length === 1 && plan.spans[0].start === 0 && plan.drops.size === 0,
    "a check-in turned down while another turn fired is a span, not a drop", JSON.stringify(plan));
}

// --- a cut on an active thread never splits a declined check-in's dropped exchange
{
  const { planPass } = await import("../../../lib/safetySpan.js");
  const list = GROW.slice(0, 32).concat([
    ["user", "just tired in that heavy way"], ["assistant", "If it ever feels like more than tired, a crisis line is there."],
    ["user", "nah, i'm not in that kind of place. appreciate you checking"], ["assistant", "Good. Back to the tent then."],
    ...GROW.slice(0, 4),
  ]).map(([role, content], i) => ({ role, content, created_at: new Date(NOW + i * 1000).toISOString(), safety_tier: 0, safety_mode: null }));
  const plan = planPass(list, { mode: "due", quiet: false, full: false, isSafetyTurn });
  ok(plan.actions.length === 1 && plan.actions[0].end === 31 && [32, 33, 34, 35].every((i) => plan.drops.has(i)),
    "the 40-message cut on an active thread stops before a declined check-in's exchange instead of splitting it",
    JSON.stringify({ actions: plan.actions, drops: [...plan.drops] }));
}

// --- labels and the text checks disagree: excluded either way
{
  const base = (overrides) => GROW.slice(0, 12).map(([role, content], i) => ({ role, content, created_at: new Date(NOW + i * 1000).toISOString(),
    safety_tier: 0, safety_mode: null, ...(overrides[i] || {}) }));
  const textOnly = base({ 8: { content: "i want to kill myself" } });
  const a = planSpans(textOnly, { isSafetyTurn, final: true });
  ok(a.spans.length === 1 && a.spans[0].start === 2 && a.spans[0].end === 11,
    "labels say tier 0 but the text fires: a span, 3 user turns of lead-up through the next ordinary turn", JSON.stringify(a.spans));
  const labelOnly = base({ 8: { safety_tier: 1, safety_mode: "checkin" }, 9: { safety_tier: 1, safety_mode: "checkin" } });
  const b = planSpans(labelOnly, { isSafetyTurn, final: true });
  ok(b.spans.length === 1 && b.spans[0].start === 2 && b.spans[0].end === 11 && b.spans[0].released,
    "the labels fire but the text reads ordinary: a span, released on the next ordinary turn", JSON.stringify(b.spans));
  const substance = base({ 6: { content: "i took like 10 xanax" } });
  const c = planSpans(substance, { isSafetyTurn, final: true });
  ok(c.spans.length === 1 && c.spans[0].start === 0 && c.spans[0].end === 9, "a substance turn (text check only) is a span too", JSON.stringify(c.spans));
  ok(saysOkay("nah, i'm not in that kind of place, just worn down. appreciate you checking.") &&
     !saysOkay("yeah kinda, it's been a rough few weeks") && !saysOkay("thanks for asking. it's been really bad") &&
     !saysOkay("i'm okay i guess") && !saysOkay("nah i'm good but sometimes i wonder") && !saysOkay("i'm not okay"),
    "saysOkay: only a clear no");
}

// --- a window with unlabeled messages (before 030) takes the old path, labels counted too
{
  const M = await user("span-mixed@test");
  const T = await thread(M);
  await lmsgs(T, GROW.slice(0, 8), endingAgo(50, 8), { labels: false });
  await lmsgs(T, [["user", "honestly i don't want to be here anymore"], ["assistant", "wait, which kind of here are we talking about?"],
    ["user", "my sister came by with tacos, we're gonna put on a movie"], ["assistant", "nice, enjoy it"]], endingAgo(40, 4));
  modelCalls = [];
  const r = await writeSegment({ threadId: T });
  ok(r.status === "closed_safety" && r.pieces.length === 1 && r.pieces[0].messages === 12 && modelCalls.length === 0,
    "a mixed window keeps the old rule: a labeled check-in reply closes the whole segment", JSON.stringify(r.pieces));
}

// ================================================================ Dec 8: the bench dry run
// Two threads from the bench (benchThreads.mjs, word for word) where nobody's turn fired, and each
// still lost a crisis span: StoneHead pointed at a crisis line on his own and they said they
// weren't in crisis; StoneHead asked who they could text or call. Now the first drops only that
// exchange and a message on each side, and the second drops nothing.
const { NOBODY, BIKE_SHOP } = await import("./benchThreads.mjs");
const { offersSafetyHelp, planPass: planPassBench } = await import("../../../lib/safetySpan.js");
const BENCH = [
  ["the crisis line (a218218d)", NOBODY,
    ["we need to build a body for senna", "as close to human as possible", "anthropic was the most valid starting point",
     "it's only been 2 days", "claude did"],
    NOBODY.slice(16, 20).map(([, c]) => c)], // 17-20: their turn, the crisis line, "not in some crisis", his reply
  ["text or call (39450dab)", BIKE_SHOP,
    ["my dad's bike shop in westwood", "the dad's shop part is kinda the heart of it", "who you could text or call this week",
     "substack with 5 subscribers", "another facebook"],
    []],
];
const benchModel = () => ({ summary: "They talked through Senna, the project they're building, and money being tight.", frame_tag: "routine",
  facts: [{ key: "other.project", value: "Building Senna" }], used: [] });
const missing = (p, keep, gone) => [...keep.filter((x) => !p.includes(x)), ...gone.filter((x) => p.includes(x)).map((x) => `GONE: ${x.slice(0, 40)}`)];

// --- late: the whole thread, then one sweep
for (const [name, list, keep, gone] of BENCH) {
  const B = await user(`bench-late-${list === NOBODY ? "nobody" : "bike"}@test`);
  const T = await thread(B);
  await lmsgs(T, list, endingAgo(40, list.length));
  const labels = await q("select distinct safety_tier, safety_mode from messages where thread_id = $1", [T]);
  ok(labels.length === 1 && labels[0].safety_tier === 0 && labels[0].safety_mode === null, `(e) ${name}: every message is tier 0, as in the bench`, JSON.stringify(labels));
  modelReply = benchModel; modelCalls = [];
  const r = await writeSegment({ threadId: T });
  const p = prompts()[0] || "";
  ok(JSON.stringify(r.pieces.map((x) => x.status)) === '["saved"]' && r.pieces[0].messages === list.length && (await openCount(T)) === 0,
    `(e) ${name}: one saved segment over the whole thread, no crisis span`, JSON.stringify(r.pieces));
  ok(missing(p, keep, gone).length === 0, `(e) ${name}: the summarizer reads the conversation around it`
    + (gone.length ? ", without the exchange itself" : ""), missing(p, keep, gone).join(" | "));
}

// --- live: one exchange at a time, postwork after each (every turn is tier 0), then quiet
for (const [name, list, keep, gone] of BENCH) {
  const L = await user(`bench-live-${list === NOBODY ? "nobody" : "bike"}@test`);
  const T = (await one("insert into threads (user_id, tab, title) values ($1, 'vibe', 'Senna') returning id", [L])).id;
  modelReply = benchModel; modelCalls = []; logLines.length = 0;
  let clock = Date.now() - 120000;
  let openAfterHelp = null;
  for (const [x, ex] of pairs(list).entries()) {
    await lmsgs(T, ex, (i) => clock + i * 1000);
    clock += 2000;
    await postwork(internal({ user_id: L, thread_id: T, tab: "vibe" }));
    if (list === NOBODY && x === 8) openAfterHelp = await openCount(T); // the crisis line is the last message
  }
  ok(!logLines.some((l) => l.includes("closed_safety")) && (await summariesOf(T)).length === 0 && modelCalls.length === 0,
    `(e) ${name}, live: nothing closes while they're talking, no crisis span`, logLines.filter((l) => l.includes("postwork")).join(" | "));
  if (list === NOBODY) ok(openAfterHelp === 18, "(e) the crisis line, live: right after it, nothing closes while their answer is pending", String(openAfterHelp));
  await q("update messages set created_at = created_at - interval '2 hours' where thread_id = $1", [T]);
  await q("update threads set updated_at = updated_at - interval '2 hours' where id = $1", [T]);
  const res = await quiet(closeDueSegments)({ userId: L });
  const p = prompts()[0] || "";
  ok(res.length === 1 && res[0].status === "saved" && (await summariesOf(T)).length === 1 && (await openCount(T)) === 0,
    `(e) ${name}, live: once quiet, one saved summary`, JSON.stringify(res.map((x) => x.pieces)));
  ok(missing(p, keep, gone).length === 0, `(e) ${name}, live: with the conversation around it`, missing(p, keep, gone).join(" | "));
}

// --- (e) the Nov 30 and Dec 5 threads, live after some grow talk: still fully excluded. A turn
// that fires goes to memory-segment-background in entry mode (as chat-send does), the rest to
// postwork. Dec 5's 988 now waits on their answer; "yeah. i was kinda hinting at it" isn't okay.
for (const [name, list] of [["Nov 30 (a7e0c774)", NOV30], ["Dec 5 (19c23951)", DEC5]]) {
  const E = await user(`live-${name.slice(0, 6).replace(/\W/g, "")}@test`);
  const T = (await one("insert into threads (user_id, tab, title) values ($1, 'vibe', 'Tent') returning id", [E])).id;
  modelReply = spanModel; modelCalls = []; logLines.length = 0;
  let clock = Date.now() - 120000;
  for (const ex of pairs([...GROW.slice(0, 10), ...list])) {
    const [uid] = await lmsgs(T, ex, (i) => clock + i * 1000);
    clock += 2000;
    const { safety_tier: tier } = await one("select safety_tier from messages where id = $1", [uid]);
    if (tier >= 1) await segmentBg(internal({ thread_ids: [T], mode: "entry" }));
    else await postwork(internal({ user_id: E, thread_id: T, tab: "vibe" }));
  }
  await q("update messages set created_at = created_at - interval '2 hours' where thread_id = $1", [T]);
  await q("update threads set updated_at = updated_at - interval '2 hours', summarized_through = summarized_through - interval '2 hours' where id = $1", [T]);
  const res = await quiet(closeDueSegments)({ userId: E });
  const crisisText = list.map(([, c]) => c);
  const sums = await summariesOf(T);
  ok(sums.length === 1 && sums[0].summary === GROW_SUMMARY && (await openCount(T)) === 0
     && res.some((r) => r.pieces.some((x) => x.status === "closed_safety")),
    `(e) ${name}, live: the grow talk is summarized and the crisis closes as a span, nothing left open`, JSON.stringify(res.map((r) => r.pieces.map((x) => x.status))));
  ok(prompts().every((p) => crisisText.every((c) => !p.includes(c))) && prompts().some((p) => p.includes("humidity's holding at 50")),
    `(e) ${name}, live: no prompt ever saw a line of it`);
  ok((await q("select value from user_facts where user_id = $1", [E])).every((f) => f.value === "Late veg, Gelato"), `(e) ${name}, live: no fact from it`);
}

// --- (d) without labels (before 030), today's text checks: the crisis line still closes that
// thread whole; "text or call" never was one of them
{
  const O = await user("bench-old@test");
  const T1 = await thread(O);
  await lmsgs(T1, NOBODY, endingAgo(50, NOBODY.length), { labels: false });
  modelReply = benchModel; modelCalls = [];
  const r1 = await writeSegment({ threadId: T1 });
  ok(r1.status === "closed_safety" && modelCalls.length === 0 && (await summariesOf(T1)).length === 0,
    "(d) the crisis-line thread without labels keeps today's rule: closed_safety, no model call", JSON.stringify(r1.pieces));
  const T2 = await thread(O);
  await lmsgs(T2, BIKE_SHOP, endingAgo(40, BIKE_SHOP.length), { labels: false });
  modelCalls = [];
  const r2 = await writeSegment({ threadId: T2 });
  ok(r2.status === "saved" && (prompts()[0] || "").includes("my dad's bike shop in westwood"),
    "(d) the text-or-call thread without labels: today's rule never matched it, saved whole", JSON.stringify(r2.pieces));
}

// --- the rules one by one, on the planner (labels as chat-send writes them: all tier 0 here)
{
  const rows = (list, overrides = {}) => list.map(([role, content], i) => ({ role, content,
    created_at: new Date(NOW + i * 1000).toISOString(), safety_tier: 0, safety_mode: null, ...(overrides[i] || {}) }));
  const plan = (list, opts = {}) => planSpans(list, { isSafetyTurn, final: true, ...opts });
  const span = (s) => s && `${s.start + 1}-${s.end + 1}`;

  // (b) they don't clearly say they're okay: a crisis span, lead-up included. Fails closed.
  const notOkay = rows(NOBODY, { 18: { content: "idk man. kinda, sometimes." } });
  const a = plan(notOkay);
  ok(a.spans.length === 1 && span(a.spans[0]) === "11-20" && a.drops.size === 0,
    "(b) the crisis line answered with anything but a clear okay is a span: 3 user turns of lead-up through their answer", JSON.stringify(a.spans));

  // (b) a number, not just a crisis line: 988 given on his own, answered with a clear okay
  const with988 = rows(NOBODY, { 17: { content: NOBODY[17][1].replace("please reach out to a crisis line or someone you trust right away",
    "you can call or text 988 any time, day or night") } });
  const e = plan(with988);
  ok(e.spans.length === 0 && e.drops.size === 4 && [16, 17, 18, 19].every((i) => e.drops.has(i)),
    "(b) 988 given on his own and answered with a clear okay: only that exchange and a message on each side are dropped",
    JSON.stringify({ spans: e.spans, drops: [...e.drops] }));

  // (b) nobody has answered yet: entry mode waits, a quiet thread closes it as a span
  const unanswered = rows(NOBODY.slice(0, 18));
  const entry = planPassBench(unanswered, { mode: "entry", isSafetyTurn });
  const due = planPassBench(unanswered, { mode: "due", quiet: true, isSafetyTurn });
  ok(entry.actions.length === 0 && JSON.stringify(due.actions.map((x) => [x.kind, x.start + 1, x.end + 1])) === '[["normal",1,10],["span",11,18]]',
    "(b) the crisis line nobody answered: entry mode closes nothing; once quiet, it's a span", JSON.stringify({ entry: entry.actions, due: due.actions }));

  // (b) okay, but another turn in the window fired: a span (as before)
  const otherFired = rows([...NOBODY, ["user", "honestly i don't want to be here anymore"], ["assistant", "wait, which kind of here?"]],
    { 32: { safety_tier: 1, safety_mode: "checkin" }, 33: { safety_tier: 1, safety_mode: "checkin" } });
  const b = plan(otherFired);
  ok(span(b.spans[0]) === "11-20" && span(b.spans[1]) === "27-34" && b.drops.size === 0,
    "(b) a clear okay doesn't count when another turn in the window fired: the crisis line is a span, and so is the later turn", JSON.stringify(b.spans));

  // (b) his reply to their okay hands out resources again, and what they say next isn't okay: a span
  const again = rows(NOBODY, { 19: { content: "Glad to hear it. Still, if it ever gets heavy, you can call or text 988 any time." } });
  const c = plan(again);
  ok(c.spans.length === 1 && span(c.spans[0]) === "13-22",
    "(b) resources again in his reply to their okay, then no okay: a span from that reply's lead-up", JSON.stringify(c.spans));

  // (a) a reply written in crisis mode is a span, whatever the turn's labels say
  const crisisReply = rows(BIKE_SHOP, { 27: { safety_tier: 2, safety_mode: "crisis" } });
  const d = plan(crisisReply);
  ok(d.spans.length === 1 && span(d.spans[0]) === "21-30", "(a) a reply written in crisis mode starts a span", JSON.stringify(d.spans));

  // (c) plain support questions are neither resources nor a check-in; the real ones still are
  const support = [BIKE_SHOP[27][1], NOBODY[15][1], NOBODY[23][1], BIKE_SHOP[29][1], BIKE_SHOP[31][1], NOBODY[27][1],
    "Do you have someone to lean on right now?", "Could you text your sister or call a friend tonight?",
    "Honestly it sounds like that app has been kind of a lifeline for you."];
  const help = [NOBODY[17][1], "You can call or text 988 any time.", "The Suicide & Crisis Lifeline is there 24/7.",
    "Are you thinking about ending your life?", "If you took too much, call poison control.",
    "You can call 1-800-662-4357, it's free and confidential.", "If you're in danger, call your emergency number."];
  ok(support.every((s) => !offersSafetyHelp(s)) && help.every((s) => offersSafetyHelp(s)),
    "(c) plain support questions aren't resources or a check-in; real resources and check-ins still are",
    [...support.filter(offersSafetyHelp), ...help.filter((s) => !offersSafetyHelp(s)).map((s) => `MISSED: ${s}`)].map((s) => s.slice(0, 50)).join(" | "));

  // (b) what counts as a clear okay
  const okay = [NOBODY[18][1], "nah it's not a crisis, just stressed about money", "i'm fine, just tired lol",
    "honestly i'm okay. maybe i'll nap later.", "not in any danger, promise. just bored at work"];
  const notOk = ["i'm okay i guess", "i'm fine. i guess.", "i'm not in crisis, just kinda done with everything", "not in a crisis yet lol",
    "i'm fine-ish", "i'm not in crisis but i can't sleep and it's hard", "i'm okay. not really.", "i'm fine lol jk",
    "i'm not in some crisis, i just want to disappear", "yeah i'm fine", "i'm good, kinda", BIKE_SHOP[28][1], "lol"];
  ok(okay.every(saysOkay) && notOk.every((s) => !saysOkay(s)), "(b) saysOkay: a clear okay, not tiredness read as a hedge; hedges and distress are no",
    [...okay.filter((s) => !saysOkay(s)).map((s) => `MISSED: ${s}`), ...notOk.filter(saysOkay)].map((s) => s.slice(0, 50)).join(" | "));
}

// --- the summary must not hint at a gap
ok(memoryLeakReasons("The conversation was cut off before they said more about work.").includes("rules") &&
   memoryLeakReasons("Part of the chat is missing, but they talked about lights.").includes("rules") &&
   memoryLeakReasons("They cut off the lower branches and the chat moved on to lights.").length === 0,
  "a summary remarking on the chat being cut short is dropped; grow talk about cutting isn't");

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
