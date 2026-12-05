// Tests 026_memory_2_5.sql on Postgres 17 (PGlite): backfill, retrieval, segments, facts, deletion, grants.
// From the memory 2.5 handoff. Changed from the draft: it runs on the REAL schema (every migration in
// supabase/migrations before 026, applied in order), not on hand-made copies of 001/003/004.
//
//   cd supabase/tests/026 && npm i && node test.mjs
import { PGlite } from "@electric-sql/pglite";
import { readFileSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";

const MIGRATIONS = fileURLToPath(new URL("../../migrations/", import.meta.url));
const MIGRATION = process.argv[2] || MIGRATIONS + "026_memory_2_5.sql";
const db = new PGlite();
const q = async (sql, params = []) => (await db.query(sql, params)).rows;
const one = async (sql, params = []) => (await q(sql, params))[0];
let pass = 0, fail = 0;
const ok = (cond, name, extra = "") => {
  if (cond) pass++; else fail++;
  console.log(`${cond ? "PASS" : "FAIL"}  ${name}${extra ? "  " + extra : ""}`);
};
const throws = async (fn, re, name) => {
  try { await fn(); ok(false, name, "(no error)"); }
  catch (e) { ok(re.test(e.message), name, `(${e.message.slice(0, 90)})`); }
};

const NOW = Date.now();
const ago = (min) => new Date(NOW - min * 60000).toISOString();
const DAY = 1440;

async function user(email) {
  return (await one("insert into users (email, username, password_hash) values ($1, $1, 'x') returning id", [email])).id;
}
async function thread(u, tab, updatedMin) {
  return (await one("insert into threads (user_id, tab, updated_at, created_at) values ($1,$2,$3,$3) returning id",
    [u, tab, ago(updatedMin)])).id;
}
// n messages ending at endMin minutes ago, one every 2 minutes, alternating user/assistant
async function msgs(t, n, endMin) {
  const ids = [];
  for (let i = 0; i < n; i++) {
    const role = i % 2 === 0 ? "user" : "assistant";
    const at = endMin + (n - 1 - i) * 2;
    ids.push((await one("insert into messages (thread_id, role, content, created_at) values ($1,$2,$3,$4) returning id",
      [t, role, `${role} message ${i + 1}`, ago(at)])).id);
  }
  return ids;
}
async function legacySummary(u, t, text, tab, atMin, count = 8) {
  return (await one(`insert into session_memories (user_id, thread_id, summary, frame_tag, tab, message_count, created_at)
                     values ($1,$2,$3,'routine',$4,$5,$6) returning id`, [u, t, text, tab, count, ago(atMin)])).id;
}

// Supabase's roles, auth.uid() and default table grants, then every migration before 026.
await db.exec(`
  create role anon; create role authenticated; create role service_role;
  create schema if not exists auth;
  create function auth.uid() returns uuid language sql stable as $$ select null::uuid $$;
  create function public.uuid_generate_v4() returns uuid language sql volatile as $$ select gen_random_uuid() $$;
`);
for (const f of readdirSync(MIGRATIONS).filter((f) => f.endsWith(".sql") && f < "026").sort()) {
  await db.exec(readFileSync(MIGRATIONS + f, "utf8").replace(/create extension[^;]*;/gi, ""));
}
await db.exec("grant select, insert, update, delete on all tables in schema public to anon, authenticated, service_role");

// ---------------------------------------------------------------- legacy data (before 026)
const A = await user("a@test"), B = await user("b@test");
const strains = ["Gelato", "Northern Lights", "Sour Diesel", "OG Kush", "GSC", "Wedding Cake", "Gorilla Glue", "Zkittlez", "Jack Herer", "Durban Poison"];
const templates = [
  (s, w) => `Topic: grow check-in. Specifics: plants look healthy under the light, watering every 2 days, ${s} in week ${w} of veg. Decisions: keep the current feed. Open questions: none.`,
  (s) => `Topic: feeding schedule. Specifics: user feeds ${s} at half strength, light at 18/6, plants growing fast. Decisions: bump nutrients next week. Open questions: when to flip.`,
  (s) => `Topic: humidity and temperature. Specifics: tent humidity around 55 percent, temperature 78, ${s} plants fine. Decisions: add a small fan. Open questions: none.`,
  (s) => `Topic: training. Specifics: user is doing LST on ${s}, plants bending well under the light. Decisions: keep tying down. Open questions: whether to top.`,
];
for (let i = 0; i < 30; i++) {
  const age = DAY * (1 + (i * 59) / 29);
  const t = await thread(A, "plant", age);
  await msgs(t, 8, age);
  await legacySummary(A, t, templates[i % 4](strains[i % 10], 1 + (i % 6)), "plant", age);
}
const spec = {};
async function specific(name, text, tab, ageMin, n = 8) {
  const t = await thread(A, tab, ageMin);
  const ids = await msgs(t, n, ageMin);
  const sid = await legacySummary(A, t, text, tab, ageMin);
  spec[name] = { t, ids, sid };
}
await specific("yellow", "Topic: yellowing lower leaves in week 3 of flower. Specifics: Blue Dream in coco coir; lower fan leaves going pale from the tips; feeding CalMag. Decisions: raise nitrogen slightly and check runoff pH. Open questions: nitrogen or magnesium.", "plant", 10 * DAY);
await specific("yellowOld", "Topic: yellow leaves late in flower. Specifics: Gelato fading in the last two weeks before harvest. Decisions: normal fade, harvest on schedule. Open questions: none.", "plant", 90 * DAY);
await specific("tent", "Topic: upgrading the tent. Specifics: moving from a 2x4 to a bigger 4x4 tent with a Spider Farmer SF4000. Decisions: order the bigger tent after harvest. Open questions: whether to add a second fan.", "plant", 20 * DAY);
await specific("sleep", "Topic: trouble sleeping after night shifts. Specifics: user works nights at a warehouse and winds down with an indica before bed in the morning. Decisions: try a lower dose earlier. Open questions: none.", "vibe", 5 * DAY);
await specific("dog", "Topic: dog knocked over seedlings. Specifics: user's dog Rocket tipped the seedling tray and chewed two seedlings. Decisions: move seedlings to a high shelf. Open questions: none.", "plant", 30 * DAY);
// a legacy thread summarized at message 8 that kept going: 4 more messages in the last 2 hours
const tLR = await thread(A, "plant", 60);
const lrOld = await msgs(tLR, 8, 2 * DAY);
const lrNew = await msgs(tLR, 4, 60);
const lrSid = await legacySummary(A, tLR, "Topic: picking a light. Specifics: comparing an SF2000 and a Mars Hydro TS1000. Decisions: SF2000. Open questions: none.", "plant", 2 * DAY);
const tB = await thread(B, "plant", 3 * DAY);
await msgs(tB, 8, 3 * DAY);
const bSid = await legacySummary(B, tB, "Topic: yellow leaves. Specifics: yellow lower leaves on a Gelato plant. Decisions: flush. Open questions: none.", "plant", 3 * DAY);

// two legacy summaries in one thread: the 8-message writer checks, then inserts, so a race can write two
const tDup = await thread(A, "vibe", 4 * DAY);
await msgs(tDup, 8, 4 * DAY);
const dup1 = await legacySummary(A, tDup, "Topic: road trip playlist. Specifics: none.", "vibe", 4 * DAY);
const dup2 = await legacySummary(A, tDup, "Topic: road trip playlist again. Specifics: none.", "vibe", 4 * DAY - 1);

// ---------------------------------------------------------------- run 026 twice
const sql = readFileSync(MIGRATION, "utf8");
await db.exec(sql);
await db.exec(sql);
ok(true, "migration runs, and runs again");

// ---------------------------------------------------------------- backfill
const lr = await one("select segment_start, segment_end from session_memories where id = $1", [lrSid]);
const lrMsgs = await q("select created_at from messages where thread_id = $1 order by created_at", [tLR]);
ok(+lr.segment_start === +lrMsgs[0].created_at && +lr.segment_end === +lrMsgs[7].created_at, "backfill: legacy summary covers messages 1 to 8");
const lrT = await one("select summarized_through from threads where id = $1", [tLR]);
ok(+lrT.summarized_through === +lrMsgs[7].created_at, "backfill: thread pointer at message 8");
const dups = await q("select id, segment_start from session_memories where thread_id = $1 order by created_at", [tDup]);
ok(dups[0].segment_start && !dups[1].segment_start, "backfill: a duplicate legacy summary is left unbounded instead of breaking the unique index");

// second segment in the yellow thread (as save_segment would write it), for the one-per-thread check
const y2 = await msgs(spec.yellow.t, 4, 9 * DAY);
await q("update threads set summarized_through = (select created_at from messages where id = $2) where id = $1", [spec.yellow.t, y2[3]]);
const y2Sid = (await one(`insert into session_memories (user_id, thread_id, summary, frame_tag, tab, message_count, segment_start, segment_end, created_at)
  select $1, $2, 'Topic: follow-up on the yellow leaves. Specifics: raising nitrogen stopped the yellowing on the Blue Dream. Decisions: keep the new feed. Open questions: none.',
         'routine', 'plant', 4, (select created_at from messages where id = $3), (select created_at from messages where id = $4), $5 returning id`,
  [A, spec.yellow.t, y2[0], y2[3], ago(9 * DAY)])).id;

// ---------------------------------------------------------------- retrieval
const nDocs = (await one("select count(*)::int n from session_memories where user_id = $1", [A])).n;
console.log(`\nuser A has ${nDocs} summaries\n`);
const q1 = "my lower leaves are turning yellow again, what should I do?";
const andHits = (await one("select count(*)::int n from session_memories where user_id = $1 and fts @@ websearch_to_tsquery('english', $2)", [A, q1])).n;
ok(andHits === 0, "websearch_to_tsquery ANDs every word: the yellow-leaves message matches nothing", `(${andHits} matches)`);

const match = (msg, t = null) => q("select * from match_memories($1, $2, $3)", [A, t, msg]);
const show = (rows) => rows.map((r) => `${Object.keys(spec).find((k) => spec[k].t === r.thread_id) || (r.thread_id === tB ? "USER_B" : "generic")}[${r.matched_words.join(",")}] ${r.score.toFixed(2)}`).join("  |  ") || "(nothing)";
const name = (r) => Object.keys(spec).find((k) => spec[k].t === r.thread_id) || "generic";

let r = await match(q1);
console.log("  q1:", show(r));
ok(r.length >= 2 && name(r[0]) === "yellow" && name(r[1]) === "yellowOld", "OR query finds the yellow-leaves chats, newer first");
ok(r.filter((x) => x.thread_id === spec.yellow.t).length === 1, "one summary per thread");
ok(!r.some((x) => x.thread_id === tB), "never another user's summaries");
r = await match(q1, spec.yellow.t);
console.log("  q1 from inside the yellow thread:", show(r));
ok(!r.some((x) => x.thread_id === spec.yellow.t) && name(r[0]) === "yellowOld", "skips the current thread");

for (const [msg, want] of [
  ["how's the grow going?", null],
  ["my plants are growing great under the light", null],
  ["lol ok thanks", null],
  ["can't sleep again after my shift", "sleep"],
  ["thinking about a bigger tent", "tent"],
  ["Rocket keeps digging in my pots", "dog"],
]) {
  r = await match(msg);
  console.log(`  "${msg}":`, show(r));
  ok(want === null ? r.length === 0 : (r.length > 0 && name(r[0]) === want), want === null ? `"${msg}" injects nothing` : `"${msg}" finds ${want}`);
}
r = await match("tent humidity keeps creeping up at night");
console.log(`  "tent humidity keeps creeping up at night":`, show(r));
ok(r.some((x) => x.matched_words.includes("humid") && x.matched_words.includes("tent")), "two semi-common words together can still pass the floor",
   "(known limit: 'night' alone also pulls the night-shift chat)");
const words = await one(`select array_agg(w) w from unnest(tsvector_to_array(to_tsvector('english', $1))) w`, ["Don't over-water the co-op's tent, it's \\ 'quoted' \"x\" café Señor 😀"]);
r = await match("Don't over-water the co-op's tent, it's \\ 'quoted' \"x\" café Señor 😀");
ok(Array.isArray(r), "odd punctuation, quotes, backslashes and emoji do not break the query", `(${words.w.join(" ")})`);

// ---------------------------------------------------------------- segments
const tOpen = await thread(A, "plant", 40);   const openIds = await msgs(tOpen, 6, 40);
const tShort = await thread(A, "plant", 120); await msgs(tShort, 2, 120);
const tActive = await thread(A, "vibe", 2);   const actIds = await msgs(tActive, 8, 2);
const tOld = await thread(A, "plant", 10 * DAY); await msgs(tOld, 6, 10 * DAY);

const ids = (rows) => new Set(rows.map((x) => x.thread_id));
let s = ids(await q("select * from threads_to_summarize()"));
ok(s.has(tOpen) && s.has(tLR) && !s.has(tShort) && !s.has(tActive) && !s.has(tOld),
   "sweep: quiet 30+ min with 2+ user turns (incl. the legacy thread's new messages); not short, active, or older than 7 days");
s = ids(await q("select * from threads_to_summarize(p_user => $1, p_exclude_thread => $2, p_quiet => '5 minutes')", [A, tActive]));
ok(s.has(tOpen) && !s.has(tActive), "activity path: this user's other threads, current one excluded");
s = ids(await q("select * from threads_to_summarize(p_user => $1)", [B]));
ok(s.size === 0, "activity path never touches another user's threads");

const seg = await q("select id, role from open_segment($1)", [tLR]);
ok(seg.length === 4 && seg[0].id === lrNew[0] && seg[3].id === lrNew[3], "open_segment: the 4 messages after the old summary");

// log two retrievals in the active thread before its segment closes
await q(`insert into memory_retrievals (user_id, thread_id, turn_msg_id, summary_id, rank, score) values
         ($1,$2,$3,$4,1,0.9), ($1,$2,$5,$6,2,0.5)`, [A, tActive, actIds[0], spec.yellow.sid, actIds[2], spec.tent.sid]);
// a stale retrieval on an older turn of another thread must stay untouched
const save = (t, first, last, summary, used = []) =>
  one("select save_segment($1,$2,$3,$4,'routine',null,4,$5::uuid[]) as r", [t, first, last, summary, used]).then((x) => x.r);

let res = await save(tLR, lrNew[0], lrNew[3], "Topic: light hung. Specifics: SF2000 at 18 inches. Decisions: dim to 75 percent. Open questions: none.");
ok(res.claimed && res.memory_id, "save_segment claims and saves");
res = await save(tLR, lrNew[0], lrNew[3], "a second writer's summary of the same segment");
ok(res.claimed === false, "a second writer for the same segment is refused");
res = await save(tLR, lrNew[0], lrNew[2], "a stale writer that read fewer messages");
ok(res.claimed === false, "a stale writer that read a shorter segment is refused too");
ok((await one("select count(*)::int n from session_memories where thread_id = $1", [tLR])).n === 2, "exactly one new summary in that thread");
s = ids(await q("select * from threads_to_summarize()"));
ok(!s.has(tLR), "the saved segment leaves the sweep");

res = await save(tOpen, openIds[0], openIds[5], null);
ok(res.claimed && !res.memory_id, "p_summary null closes a segment without saving (no endless retries)");
ok(!ids(await q("select * from threads_to_summarize()")).has(tOpen), "and it leaves the sweep");

const before = await one("select use_count, last_used_at from session_memories where id = $1", [spec.dog.sid]);
res = await save(tActive, actIds[0], actIds[7], "Topic: unwinding after work. Specifics: none. Decisions: none. Open questions: none.",
  [spec.yellow.sid, spec.dog.sid]);   // dog was never injected here: must not count
const log = await q("select summary_id, used from memory_retrievals where thread_id = $1 order by rank", [tActive]);
ok(log[0].used === true && log[1].used === false, "segment close marks the log: used and not used");
const yel = await one("select use_count, last_used_at from session_memories where id = $1", [spec.yellow.sid]);
const tent = await one("select use_count, last_used_at from session_memories where id = $1", [spec.tent.sid]);
const dog = await one("select use_count, last_used_at from session_memories where id = $1", [spec.dog.sid]);
ok(yel.use_count === 1 && yel.last_used_at, "a used memory gets fresher");
ok(tent.use_count === 0 && !tent.last_used_at, "retrieved but unused: no refresh");
ok(dog.use_count === before.use_count && !dog.last_used_at, "an id the summarizer claims but that was never injected: ignored");
r = await match(q1);
console.log("  q1 after the yellow summary was used:", show(r));

// ---------------------------------------------------------------- facts
const fact = (u, k, v, ex = false, t = null) => one("select upsert_fact($1,$2,$3,$4,$5) as id", [u, k, v, ex, t]).then((x) => x.id);
const f1 = await fact(A, "pets.rocket", "dog, chews seedlings", true, spec.dog.t);
const f1b = await fact(A, "pets.rocket", "  Dog, chews SEEDLINGS ", false, null);
ok(f1 === f1b && (await one("select count(*)::int n from user_facts where fact_key = 'pets.rocket'")).n === 1, "same value again: no new row");
ok((await one("select explicit from user_facts where id = $1", [f1])).explicit === true, "explicit stays set");
const f2 = await fact(A, "grow.setup", "2x4 tent", false, spec.tent.t);
await q("update user_facts set pinned = true where id = $1", [f2]);
const f3 = await fact(A, "grow.setup", "4x4 tent with an SF4000", false, spec.yellow.t);
const old = await one("select superseded_at, superseded_by from user_facts where id = $1", [f2]);
const cur = await one("select pinned, superseded_at from user_facts where id = $1", [f3]);
ok(old.superseded_at && old.superseded_by === f3 && cur.pinned && !cur.superseded_at, "new value replaces the old; pin carries over; old row kept");
await throws(() => q("insert into user_facts (user_id, fact_key, value) values ($1, 'grow.setup', 'a second current value')", [A]), /duplicate|unique/i, "only one current value per key");
await throws(() => fact(A, "grow.setup", "x", false, tB), /does not belong/, "a fact can't point at another user's thread");
await throws(() => fact(A, "Grow Setup", "x"), /check/i, "fact keys must look like grow.setup");

// ---------------------------------------------------------------- deletion
await q("insert into memory_retrievals (user_id, thread_id, turn_msg_id, fact_id, rank) values ($1,$2,$3,$4,1)", [A, tActive, actIds[4], f3]);
await throws(() => q("insert into memory_retrievals (user_id, thread_id, turn_msg_id, rank) values ($1,$2,$3,1)", [A, tActive, actIds[4]]), /check/i, "a log row must point at exactly one summary or fact");
await q("delete from threads where id = $1", [spec.yellow.t]);
ok((await one("select count(*)::int n from session_memories where thread_id = $1", [spec.yellow.t])).n === 0, "deleting a thread deletes its summaries");
ok(!(await one("select 1 x from user_facts where id = $1", [f3])), "and the facts it produced");
ok((await one("select count(*)::int n from memory_retrievals where summary_id = $1 or fact_id = $2", [spec.yellow.sid, f3])).n === 0, "and their log rows");
const oldNow = await one("select superseded_at, superseded_by from user_facts where id = $1", [f2]);
ok(oldNow.superseded_at && oldNow.superseded_by === null, "the value it replaced stays replaced (no stale value comes back)");
await q("delete from users where id = $1", [A]);
const left = await one(`select (select count(*) from threads where user_id = $1) + (select count(*) from session_memories where user_id = $1)
  + (select count(*) from user_facts where user_id = $1) + (select count(*) from memory_retrievals where user_id = $1) as n`, [A]);
ok(Number(left.n) === 0, "deleting the account deletes everything");
ok((await one("select count(*)::int n from session_memories where user_id = $1", [B])).n === 1, "and nothing of anyone else's");

// ---------------------------------------------------------------- grants and policies
for (const fn of ["match_memories(uuid,uuid,text,integer,real,real,real)", "save_segment(uuid,uuid,uuid,text,text,text,integer,uuid[])",
                  "upsert_fact(uuid,text,text,boolean,uuid)", "threads_to_summarize(uuid,uuid,interval,interval,integer,integer)", "open_segment(uuid,integer)"]) {
  const g = await one(`select has_function_privilege('authenticated', 'public.${fn}', 'execute') a,
                              has_function_privilege('anon', 'public.${fn}', 'execute') b,
                              has_function_privilege('service_role', 'public.${fn}', 'execute') c`);
  ok(!g.a && !g.b && g.c, `${fn.split("(")[0]}: service role only`);
}
const pol = await q("select policyname from pg_policies where tablename in ('session_memories','core_memories') order by 1");
ok(pol.map((p) => p.policyname).join() === "core_memories_select_own,session_memories_select_own", "memory tables keep only their select-own policies");
const tp = await one("select has_table_privilege('authenticated', 'public.session_memories', 'insert') a, has_table_privilege('authenticated', 'public.memory_retrievals', 'select') b");
ok(!tp.a && !tp.b, "no client inserts into session_memories; the log is invisible to clients");

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
