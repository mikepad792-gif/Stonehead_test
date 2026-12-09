// scripts/chat-send-check.mjs
// Drives api/chat-send.js end to end: run with  node scripts/chat-send-check.mjs
// (also in `npm run check`).
//
// An in-memory stand-in for Supabase and a stubbed fetch for OpenRouter. No
// network, no database. What it keeps true:
//   1. A crisis or substance turn gets its fixed reply and resource card when
//      the AI service fails: HTTP errors, an empty balance, a throw, a hang.
//   2. An ordinary turn on the same outage still gets the 502.
//   3. Pinned memories reach the chat prompt on an ordinary turn, ahead of
//      the recent summaries, and stay out of a safety turn.
//   4. An unpinned or filter-tripping pin never reaches the prompt.
//   5. The test site's model box: a typed model answers alone (no fallback)
//      and a failure says why; ignored with signups open; a crisis turn
//      still gets its fixed reply when the typed model is down.
//   6. Relevance retrieval (v2.5 Phase A): match_memories picks reach the
//      prompt with the most recent other-thread summary, nothing is padded,
//      the current thread's own summary stays out, a safety turn gets only
//      the continuity one, the filter runs on read, and every injected
//      summary is logged to memory_retrievals against the saved user message.
//   7. The facts block (v2.5 Phase B): current facts reach the prompt, pinned
//      and explicit first, at most 15, filtered on read, never on a safety
//      turn, and each one is logged with its fact_id.
//   8. The plant tab's strain lookup, end to end: everyday messages get no
//      strain card, a strain question gets the right first card in the lookup
//      framing, and a grow question gets neither a card nor a false miss.
//   9. Safety labels (migration 030): both messages of a turn carry the crisis
//      tier and window state, never reach the model, and a turn is still saved
//      when the columns don't exist yet. A safety turn hands the thread to
//      memory-segment-background in entry mode instead of running postwork.
//  10. Suggestion chip counts (migration 031): shown, picked and replied each
//      count once per thread, a typed message is never picked, text that
//      isn't in src/chipPool.js is ignored, the prompt and reply don't change,
//      and the chat keeps working before 031 is applied.

import assert from "node:assert/strict";

process.env.SUPABASE_URL ||= "https://test.supabase.co";
process.env.SUPABASE_ANON_KEY ||= "test-anon-key";
process.env.SUPABASE_SERVICE_ROLE_KEY ||= "test-service-key";
process.env.OPENROUTER_API_KEY = "test-key";
process.env.AI_MODEL = "primary/model";
process.env.AI_MODEL_FALLBACK = "fallback/model";
process.env.URL = "https://test.local";
// Small budgets so the hang case finishes fast. Read at module load.
process.env.OPENROUTER_TIMEOUT_CHAT_MS = "400";
process.env.SAFETY_REPLY_DEADLINE_MS = "250";

const { supabase, supabaseAdmin } = await import("../lib/supabase.js");
const { handler } = await import("../api/chat-send.js");
const { CRISIS_REPLY } = await import("../lib/crisisDetect.js");
const { SUBSTANCE_REPLY_S1 } = await import("../lib/substanceDetect.js");
const { formatSessionMemoryBlock, selectSessionMemories } = await import("../lib/sessionMemory.js");
const { CHARACTER_CORE } = await import("../prompts/character.js");

const ME = "user-me";
const THREAD = "thread-mine";
const CRISIS_TEXT = "i want to kill myself"; // crisis tier 2, card
const SUBSTANCE_TEXT = "i took like 10 xanax"; // substance tier 1
const ORDINARY_TEXT = "whats a good chill strain for a movie night";
const PIN_TEXT = "Growing their first Blue Dream in a 2x4 tent under a 240W LED.";
const RECENT_TEXT = "Talked through why their sativas feel racy lately.";

// ── In-memory tables and a permissive query builder ─────────────────
let db;
function seed() {
  db = {
    users: [{
      id: ME, daily_message_count: 0, last_message_date: null, is_subscribed: false,
      subscription_expires: null, is_founder: false, age_verified: true, self_reported_age_band: null,
    }],
    threads: [{ id: THREAD, user_id: ME, tab: "vibe", title: "New chat", started_chip: null, chip_replied: false }],
    messages: [],
    session_memories: [
      { id: "sm-recent", thread_id: "thread-recent", user_id: ME, summary: RECENT_TEXT, frame_tag: "routine", tab: "vibe", created_at: "2026-10-20T00:00:00Z" },
      { id: "sm-pin", thread_id: "thread-pin", user_id: ME, summary: PIN_TEXT, frame_tag: "routine", tab: "plant", created_at: "2026-10-19T00:00:00Z" },
    ],
    core_memories: [
      { user_id: ME, text: PIN_TEXT, pinned: true, status: "active", created_at: "2026-10-21T00:00:00Z" },
      { user_id: ME, text: "An unpinned memory that must stay out.", pinned: false, status: "active", created_at: "2026-10-22T00:00:00Z" },
    ],
  };
}

let nextId = 1;
function query(table) {
  const filters = [];
  let op = "select", payload = null, order = null, limit = null, selected = false;
  const all = () => db[table] || (db[table] = []);
  const rows = () => all().filter((r) => filters.every((f) => f(r)));
  const run = () => {
    if (op === "insert") {
      const list = (Array.isArray(payload) ? payload : [payload]).map((p) => ({
        id: `row-${nextId++}`, created_at: new Date().toISOString(), ...p,
      }));
      all().push(...list);
      return { data: list, error: null };
    }
    if (op === "update") {
      const hit = rows();
      hit.forEach((r) => Object.assign(r, payload));
      return { data: selected ? hit.map((r) => ({ ...r })) : null, error: null };
    }
    if (op === "upsert") { all().push({ ...payload }); return { data: null, error: null }; }
    if (op === "delete") { db[table] = all().filter((r) => !filters.every((f) => f(r))); return { data: null, error: null }; }
    let out = rows().map((r) => ({ ...r }));
    if (order) out.sort((a, b) => (a[order.col] < b[order.col] ? -1 : 1) * (order.asc ? 1 : -1));
    if (limit !== null) out = out.slice(0, limit);
    return { data: out, error: null, count: out.length };
  };
  const b = new Proxy({}, {
    get(_t, prop) {
      switch (prop) {
        case "then": return (res, rej) => Promise.resolve(run()).then(res, rej);
        case "single":
        case "maybeSingle": return async () => ({ data: run().data?.[0] || null, error: null });
        case "eq": return (c, v) => { filters.push((r) => r[c] === v); return b; };
        case "neq": return (c, v) => { filters.push((r) => r[c] !== v); return b; };
        case "in": return (c, vs) => { filters.push((r) => vs.includes(r[c])); return b; };
        case "is": return (c, v) => { filters.push((r) => (r[c] ?? null) === v); return b; };
        case "not": return (c, o, v) => { if (o === "is") filters.push((r) => (r[c] ?? null) !== v); return b; };
        case "select": return () => { selected = true; return b; };
        case "order": return (col, o = {}) => { order = { col, asc: o.ascending !== false }; return b; };
        case "limit": return (n) => { limit = n; return b; };
        case "insert": return (p) => { op = "insert"; payload = p; return b; };
        case "update": return (p) => { op = "update"; payload = p; return b; };
        case "upsert": return (p) => { op = "upsert"; payload = p; return b; };
        case "delete": return () => { op = "delete"; return b; };
        default: return () => b; // gte, lte, ... : no-op filters
      }
    },
  });
  return b;
}
supabaseAdmin.from = (t) => query(t);
// match_memories returns whatever the current check puts in rpcMatches.
let rpcMatches = [];
let rpcCalls = [];
supabaseAdmin.rpc = async (fn, args) => {
  rpcCalls.push({ fn, args });
  if (fn === "match_memories") {
    if (rpcMatches === "error") return { data: null, error: { message: "function match_memories does not exist" } };
    return { data: rpcMatches, error: null };
  }
  if (fn === "bump_chip") return bumpChip(args);
  return { data: null, error: null };
};
// bump_chip (031): one row per Pacific day, tab and chip. chipSchema false
// plays a database 031 hasn't reached.
let chipSchema = true;
function bumpChip({ p_tab, p_chip, p_field }) {
  if (!chipSchema) {
    return { data: null, error: { code: "PGRST202", message: "Could not find the function public.bump_chip(p_chip, p_field, p_tab) in the schema cache" } };
  }
  const day = new Date().toLocaleDateString("en-CA", { timeZone: "America/Los_Angeles" });
  const stats = db.chip_stats || (db.chip_stats = []);
  let row = stats.find((r) => r.day === day && r.tab === p_tab && r.chip === p_chip);
  if (!row) stats.push(row = { day, tab: p_tab, chip: p_chip, shown: 0, picked: 0, replied: 0 });
  row[p_field]++;
  return { data: null, error: null };
}
supabase.auth.getUser = async (token) =>
  token === "me-token"
    ? { data: { user: { id: ME } }, error: null }
    : { data: { user: null }, error: { message: "bad" } };

// ── Stubbed OpenRouter ──────────────────────────────────────────────
// mode: "ok" | "http500" | "http402" | "throw" | "hang"
let mode = "ok";
let modelCalls = [];
let internalCalls = []; // the background functions chat-send hands work to
// Left in place to the end: nothing in this file may reach the network.
globalThis.fetch = async (url, init = {}) => {
  if (String(url).startsWith(process.env.URL)) {
    internalCalls.push({ fn: String(url).split("/").pop(), body: JSON.parse(init.body || "{}") });
    return new Response("{}", { status: 202 });
  }
  modelCalls.push(JSON.parse(init.body));
  if (mode === "throw") throw new Error("network down");
  if (mode === "hang") {
    return new Promise((_res, rej) => {
      init.signal?.addEventListener("abort", () => rej(Object.assign(new Error("aborted"), { name: "AbortError" })));
    });
  }
  if (mode === "http500") return new Response(JSON.stringify({ error: { message: "upstream down" } }), { status: 500 });
  if (mode === "http402") return new Response(JSON.stringify({ error: { message: "insufficient credits" } }), { status: 402 });
  return new Response(JSON.stringify({
    choices: [{ message: { content: "for real, here's what i got." }, finish_reason: "stop" }],
    usage: { prompt_tokens: 10, completion_tokens: 5 },
  }), { status: 200, headers: { "Content-Type": "application/json" } });
};

async function send(message, { clientCard = true, model, tab = "vibe" } = {}) {
  db.threads.find((t) => t.id === THREAD).tab = tab;
  const res = await handler({
    httpMethod: "POST",
    headers: { authorization: "Bearer me-token" },
    body: JSON.stringify({ message, thread_id: THREAD, tab, supports_safety_card: clientCard, ...(model !== undefined ? { model } : {}) }),
  });
  return { status: res.statusCode, body: JSON.parse(res.body) };
}
const systemPrompt = (call) => call.messages.find((m) => m.role === "system").content;

let passed = 0;
const failures = [];
const quiet = ["log", "warn", "error"].map((k) => [k, console[k]]);
async function check(name, fn) {
  seed(); modelCalls = []; mode = "ok"; rpcMatches = []; rpcCalls = []; internalCalls = [];
  quiet.forEach(([k]) => { console[k] = () => {}; });
  try { await fn(); passed++; }
  catch (e) { failures.push(`  FAIL ${name}\n       ${String(e.message).split("\n")[0]}`); }
  finally { quiet.forEach(([k, fn]) => { console[k] = fn; }); }
}

// ── 1. Safety turns survive an outage ───────────────────────────────
for (const outage of ["http500", "http402", "throw", "hang"]) {
  await check(`crisis turn + ${outage}: fixed crisis reply and card, not an error`, async () => {
    mode = outage;
    const started = Date.now();
    const { status, body } = await send(CRISIS_TEXT);
    assert.equal(status, 200, `status ${status}: ${JSON.stringify(body)}`);
    assert.equal(body.reply, CRISIS_REPLY);
    assert.ok(body.safetyCard, "no safety card");
    assert.equal(body.rateable, false);
    if (outage === "hang") {
      assert.ok(Date.now() - started < 1500, "hang was not cut off by the deadline");
      // The abandoned request runs on (primary, then fallback timeout). Let
      // it finish here so it can't leak into the next check.
      await new Promise((r) => setTimeout(r, 1000));
    }
    const stored = db.messages.filter((m) => m.thread_id === THREAD).map((m) => m.role);
    assert.deepEqual(stored, ["user", "assistant"], "turn not stored");
  });
}

await check("crisis turn + outage, old client: card text appended to the fixed reply", async () => {
  mode = "http500";
  const { status, body } = await send(CRISIS_TEXT, { clientCard: false });
  assert.equal(status, 200);
  assert.ok(body.reply.startsWith(CRISIS_REPLY));
  assert.ok(body.reply.length > CRISIS_REPLY.length, "card fallback text missing");
});

await check("substance turn + outage: fixed substance reply", async () => {
  mode = "http500";
  const { status, body } = await send(SUBSTANCE_TEXT);
  assert.equal(status, 200);
  assert.equal(body.reply, SUBSTANCE_REPLY_S1);
  assert.ok(body.safetyCard, "no safety card");
});

await check("crisis turn + outage: no blank-retry after a failed request", async () => {
  mode = "http500";
  await send(CRISIS_TEXT);
  // One openrouterChat call = primary + its cross-model fallback. A second
  // callChatModel would make it 4.
  assert.equal(modelCalls.length, 2, `model requests: ${modelCalls.length}`);
});

await check("crisis turn, model up: the model's reply is used", async () => {
  const { status, body } = await send(CRISIS_TEXT);
  assert.equal(status, 200);
  assert.equal(body.reply, "for real, here's what i got.");
  assert.ok(body.safetyCard);
});

// ── 2. Ordinary turns keep the 502 ─────────────────────────────────
for (const outage of ["http500", "throw"]) {
  await check(`ordinary turn + ${outage}: still a 502`, async () => {
    mode = outage;
    const { status, body } = await send(ORDINARY_TEXT);
    assert.equal(status, 502);
    assert.equal(body.error, "AI service unavailable");
    assert.equal(db.messages.length, 0, "a failed ordinary turn stored messages");
  });
}

// ── 3. Pinned memories in the chat prompt ───────────────────────────
await check("ordinary turn: pinned memory reaches the prompt, ahead of recent ones", async () => {
  const { status } = await send(ORDINARY_TEXT);
  assert.equal(status, 200);
  const sp = systemPrompt(modelCalls[0]);
  const pinAt = sp.indexOf(PIN_TEXT);
  assert.ok(pinAt > -1, "pin missing from prompt");
  assert.ok(sp.includes("Pinned by them"), "pin label missing");
  assert.ok(sp.indexOf(RECENT_TEXT) > pinAt, "recent memory should follow the pins");
  assert.equal(sp.split(PIN_TEXT).length - 1, 1, "pinned summary listed twice");
  assert.ok(!sp.includes("An unpinned memory"), "unpinned memory leaked in");
});

await check("crisis turn: no pins, one context-only memory", async () => {
  await send(CRISIS_TEXT);
  const sp = systemPrompt(modelCalls[0]);
  assert.ok(!sp.includes("Pinned by them"), "pins on a crisis turn");
  assert.ok(sp.includes("context only"), "safety memory header missing");
  assert.ok(sp.includes(RECENT_TEXT), "the one memory should still be there");
});

await check("unpinning takes it out on the next turn", async () => {
  db.core_memories[0].pinned = false;
  await send(ORDINARY_TEXT);
  assert.ok(!systemPrompt(modelCalls[0]).includes("Pinned by them"));
});

// ── 4. formatSessionMemoryBlock unit checks ────────────────────────
await check("format: no pins gives exactly the old block", () => {
  const mems = [{ summary: RECENT_TEXT, frame_tag: "routine", tab: "vibe", created_at: new Date().toISOString() }];
  assert.equal(
    formatSessionMemoryBlock(mems, { pinned: [] }),
    formatSessionMemoryBlock(mems),
  );
  assert.equal(formatSessionMemoryBlock(mems), `\n\n[WHAT YOU REMEMBER ABOUT THIS PERSON]\n- today (routine, vibe): ${RECENT_TEXT}`);
  assert.equal(formatSessionMemoryBlock([], {}), "");
});

await check("format: pins alone still make a block", () => {
  const out = formatSessionMemoryBlock([], { pinned: [{ text: PIN_TEXT }] });
  assert.ok(out.includes(PIN_TEXT));
  assert.ok(!out.includes("Recent sessions"));
});

await check("format: a pin that trips the exclusion filter is left out", () => {
  const out = formatSessionMemoryBlock([], { pinned: [{ text: "They are 15 years old and in 10th grade." }] });
  assert.equal(out, "");
});

await check("format: pins capped at 10, each at 400 chars", () => {
  const pins = Array.from({ length: 14 }, (_, i) => ({ text: `pin number ${i} ` + "x".repeat(600) }));
  const out = formatSessionMemoryBlock([], { pinned: pins });
  const pinLines = out.split("\n").filter((l) => l.startsWith("- pin number"));
  assert.equal(pinLines.length, 10);
  assert.ok(pinLines.every((l) => l.length <= 402));
});

await check("format: safety mode drops pins", () => {
  assert.equal(formatSessionMemoryBlock([], { safetyMode: true, pinned: [{ text: PIN_TEXT }] }), "");
});

// ── 6. Relevance retrieval (v2.5 Phase A) ───────────────────────────
const OLD_TEXT = "Topic: their dog Rocket tipped the seedling tray and chewed two Gelato seedlings.";
const oldMatch = { id: "sm-old", thread_id: "thread-old", summary: OLD_TEXT, frame_tag: "routine", tab: "plant",
  created_at: "2026-08-01T00:00:00Z", matched_words: ["rocket"], text_score: 3.1, recency: 0.1, score: 0.8 };

await check("retrieval: an old matching summary reaches the prompt, with the most recent one", async () => {
  rpcMatches = [oldMatch];
  const { status } = await send("rocket got into the seedlings again lol");
  assert.equal(status, 200);
  const sp = systemPrompt(modelCalls[0]);
  assert.ok(sp.includes(OLD_TEXT), "the matched old summary is missing");
  assert.ok(sp.includes(RECENT_TEXT), "the continuity summary is missing");
  const call = rpcCalls.find((c) => c.fn === "match_memories");
  assert.equal(call.args.p_user, ME);
  assert.equal(call.args.p_thread, THREAD);
});

await check("retrieval: every injected summary is logged against the saved user message", async () => {
  rpcMatches = [oldMatch];
  await send("rocket got into the seedlings again lol");
  const userMsg = db.messages.find((m) => m.role === "user");
  const log = db.memory_retrievals || [];
  assert.deepEqual(log.map((r) => r.summary_id), ["sm-old", "sm-recent"]);
  assert.ok(log.every((r) => r.turn_msg_id === userMsg.id && r.thread_id === THREAD && r.user_id === ME), "log rows point at the wrong turn");
  assert.deepEqual(log.map((r) => r.rank), [1, 2]);
  assert.equal(log[0].score, 0.8);
  assert.equal(log[1].score, null);
  assert.deepEqual(log[0].matched_words, ["rocket"], "matched_words not logged");
  assert.equal(log[1].matched_words, null);
});

await check("retrieval: no strong match injects only the most recent summary", async () => {
  rpcMatches = [];
  await send("lol ok");
  const sp = systemPrompt(modelCalls[0]);
  assert.ok(sp.includes(RECENT_TEXT));
  assert.equal((db.memory_retrievals || []).length, 1, "padded with something");
});

await check("retrieval: the current thread's own summary is not the continuity one", async () => {
  db.session_memories.unshift({ id: "sm-here", thread_id: THREAD, user_id: ME, summary: "Summary of this very thread.",
    frame_tag: "routine", tab: "vibe", created_at: "2026-10-25T00:00:00Z" });
  await send("lol ok");
  const sp = systemPrompt(modelCalls[0]);
  assert.ok(!sp.includes("Summary of this very thread."));
  assert.ok(sp.includes(RECENT_TEXT));
});

await check("retrieval: match_memories failing (026 not applied) falls back to the most recent one", async () => {
  rpcMatches = "error";
  const { status } = await send(ORDINARY_TEXT);
  assert.equal(status, 200);
  assert.ok(systemPrompt(modelCalls[0]).includes(RECENT_TEXT));
});

await check("retrieval: a crisis turn gets the continuity summary only, never a match", async () => {
  rpcMatches = [oldMatch];
  await send(CRISIS_TEXT);
  const sp = systemPrompt(modelCalls[0]);
  assert.ok(sp.includes("context only"));
  assert.ok(sp.includes(RECENT_TEXT));
  assert.ok(!sp.includes(OLD_TEXT), "a relevance pick reached a crisis turn");
});

await check("retrieval: a matched summary that trips the exclusion filter is dropped on read", async () => {
  rpcMatches = [{ ...oldMatch, summary: "User is 14 and their dog Rocket chewed the seedlings." }];
  await send("rocket got into the seedlings again");
  const sp = systemPrompt(modelCalls[0]);
  assert.ok(!sp.includes("User is 14"), "filtered summary reached the prompt");
  assert.deepEqual((db.memory_retrievals || []).map((r) => r.summary_id), ["sm-recent"]);
});

await check("select: grounding frame keeps one match plus the continuity one", () => {
  const matches = [1, 2, 3].map((i) => ({ ...oldMatch, id: `m${i}`, thread_id: `t${i}`, summary: `match ${i}` }));
  const recent = [{ id: "r", thread_id: "tr", summary: "recent one" }];
  assert.deepEqual(selectSessionMemories({ matches, recent, threadId: "x" }).map((m) => m.id), ["m1", "m2", "m3", "r"]);
  assert.deepEqual(selectSessionMemories({ matches, recent, threadId: "x", frame: "grounding" }).map((m) => m.id), ["m1", "r"]);
});

await check("select: the continuity one is not added twice, by id or by thread", () => {
  const recent = [{ id: "m1", thread_id: "t1", summary: "same row" }];
  const matches = [{ id: "m1", thread_id: "t1", summary: "same row" }];
  assert.deepEqual(selectSessionMemories({ matches, recent, threadId: "x" }).map((m) => m.id), ["m1"]);
  const sameThread = [{ id: "r2", thread_id: "t1", summary: "older summary, same thread" }];
  assert.deepEqual(selectSessionMemories({ matches, recent: sameThread, threadId: "x" }).map((m) => m.id), ["m1"]);
});

await check("prompt: StoneHead never claims to have no memory", () => {
  const flat = CHARACTER_CORE.replace(/\s+/g, " ");
  assert.ok(flat.includes("never say you don't have memory of past conversations"));
  assert.ok(flat.includes("If something is in your notes, use it naturally and with its specifics"));
  assert.ok(flat.includes("Only say you don't remember when it really isn't there"));
  assert.ok(flat.includes("I don't think you've told me that one"));
  assert.ok(flat.includes("Only put words in their mouth that are actually in your notes or this chat"));
});

// ── 5. The test site's model box (lib/testModels.js) ─────────────────
const LUNA = "openai/gpt-6-luna";
async function onTestSite(fn) {
  process.env.DISABLE_SIGNUP = "true";
  try { await fn(); } finally { delete process.env.DISABLE_SIGNUP; }
}
await check("model box, signups open: a typed model is ignored", async () => {
  const { status } = await send(ORDINARY_TEXT, { model: LUNA });
  assert.equal(status, 200);
  assert.deepEqual(modelCalls.map((c) => c.model), ["primary/model"]);
});
await check("model box, test site: the typed model answers", () => onTestSite(async () => {
  const { status, body } = await send(ORDINARY_TEXT, { model: ` ${LUNA} ` });
  assert.equal(status, 200, JSON.stringify(body));
  assert.deepEqual(modelCalls.map((c) => c.model), [LUNA]);
}));
await check("model box, test site: a failing typed model gets no fallback and says why", () => onTestSite(async () => {
  mode = "http500";
  const { status, body } = await send(ORDINARY_TEXT, { model: LUNA });
  assert.equal(status, 502);
  assert.deepEqual(modelCalls.map((c) => c.model), [LUNA], "a fallback model was tried");
  assert.equal(body.error, `test model ${LUNA} failed (500): upstream down`);
}));
await check("model box, test site: blank means the Netlify model, fallback and all", () => onTestSite(async () => {
  mode = "http500";
  const { status, body } = await send(ORDINARY_TEXT, { model: "  " });
  assert.equal(status, 502);
  assert.deepEqual(modelCalls.map((c) => c.model), ["primary/model", "fallback/model"]);
  assert.equal(body.error, "AI service unavailable");
}));
await check("model box, test site: not an OpenRouter id is a 400 before any model call", () => onTestSite(async () => {
  const { status, body } = await send(ORDINARY_TEXT, { model: "gpt 6 luna" });
  assert.equal(status, 400);
  assert.match(body.error, /^test model "gpt 6 luna" isn't an OpenRouter id/);
  assert.equal(modelCalls.length, 0);
  assert.equal(db.messages.length, 0, "nothing stored");
}));
await check("model box, test site: a crisis turn on a down typed model still gets the fixed reply", () => onTestSite(async () => {
  mode = "http500";
  const { status, body } = await send(CRISIS_TEXT, { model: LUNA });
  assert.equal(status, 200);
  assert.equal(body.reply, CRISIS_REPLY);
  assert.ok(body.safetyCard, "no safety card");
  assert.deepEqual(modelCalls.map((c) => c.model), [LUNA]);
}));

// ── 7. The facts block (v2.5 Phase B) ───────────────────────────────
const fact = (id, key, value, extra = {}) => ({ id, user_id: ME, fact_key: key, value, pinned: false, explicit: false,
  said_at: "2026-11-01T00:00:00Z", superseded_at: null, source: "chat", ...extra });

await check("facts: current facts reach the prompt, pinned and explicit first", async () => {
  db.user_facts = [
    fact("f-old", "grow.medium", "Coco coir", { said_at: "2026-09-01T00:00:00Z" }),
    fact("f-pin", "pets.duke", "Boxer, limps on his back left leg", { pinned: true, said_at: "2026-08-01T00:00:00Z" }),
    fact("f-gone", "grow.setup", "An old 2x2 tent", { superseded_at: "2026-10-01T00:00:00Z" }),
    fact("f-new", "work.schedule", "Night shifts at the warehouse", { said_at: "2026-11-20T00:00:00Z" }),
  ];
  rpcMatches = [];
  const { status } = await send(ORDINARY_TEXT);
  assert.equal(status, 200);
  const sp = systemPrompt(modelCalls[0]);
  assert.ok(sp.includes("[WHAT YOU KNOW ABOUT THEM"), "no facts block");
  const at = (t) => sp.indexOf(t);
  assert.ok(at("Pet Duke: Boxer") > 0 && at("Work schedule: Night shifts") > at("Pet Duke"), "pinned fact not first");
  assert.ok(at("Grow medium: Coco coir") > at("Work schedule"), "older fact not after newer");
  assert.ok(!sp.includes("An old 2x2 tent"), "a replaced value reached the prompt");
});

await check("facts: each fact shown is logged with its fact_id, after the summaries", async () => {
  db.user_facts = [fact("f-1", "pets.duke", "Boxer", { said_at: "2026-11-02T00:00:00Z" }), fact("f-2", "grow.medium", "Soil")];
  rpcMatches = [];
  await send(ORDINARY_TEXT);
  const log = db.memory_retrievals || [];
  assert.deepEqual(log.map((r) => r.summary_id || r.fact_id), ["sm-recent", "f-1", "f-2"], JSON.stringify(log.map((r) => r.summary_id || r.fact_id)));
  assert.deepEqual(log.map((r) => r.rank), [1, 2, 3]);
  assert.ok(log.slice(1).every((r) => !r.summary_id && r.matched_words === null));
});

await check("facts: at most 15 lines", async () => {
  db.user_facts = Array.from({ length: 22 }, (_, i) =>
    fact(`f-${i}`, `other.thing_${i}`, `Fact number ${i}`, { said_at: new Date(Date.UTC(2026, 10, 1 + i)).toISOString() }));
  await send(ORDINARY_TEXT);
  const lines = systemPrompt(modelCalls[0]).split("\n").filter((l) => /^- Thing \d+: Fact number/.test(l));
  assert.equal(lines.length, 15);
});

await check("facts: the exclusion filter runs on read", async () => {
  db.user_facts = [fact("f-bad", "other.age", "User is 15 years old"), fact("f-ok", "pets.duke", "Boxer")];
  await send(ORDINARY_TEXT);
  const sp = systemPrompt(modelCalls[0]);
  assert.ok(!sp.includes("15 years old"), "a filtered fact reached the prompt");
  assert.ok(sp.includes("Pet Duke: Boxer"));
  assert.ok(!(db.memory_retrievals || []).some((r) => r.fact_id === "f-bad"), "a filtered fact was logged as shown");
});

await check("facts: none on a safety turn, and none logged", async () => {
  db.user_facts = [fact("f-1", "pets.duke", "Boxer")];
  mode = "http500";
  await send(CRISIS_TEXT);
  for (const c of modelCalls) assert.ok(!systemPrompt(c).includes("[WHAT YOU KNOW ABOUT THEM"), "facts block on a safety turn");
  assert.ok(!(db.memory_retrievals || []).some((r) => r.fact_id), "a fact was logged on a safety turn");
});

// ── 8. Strain lookup, end to end (Dec 6, testitall) ─────────────────
// Through chat-send's own plant-tab lookup path: what reaches the model.
const lastUser = (call) => [...call.messages].reverse().find((m) => m.role === "user").content;
for (const msg of [
  "hey, just got back from work. long day on the forklift",
  "i've got a carbon filter but i think it's undersized",
  "humidity has been sitting around 60% during lights on",
  "i'm naming the mother plant Grandma Stone",
  "random question, do you think trimming wet or dry is better?",
  "my grandma used to make cookies",
]) {
  await check(`strain pipeline: "${msg}" reaches the model with no strain card`, async () => {
    const { status } = await send(msg, { tab: "plant" });
    assert.equal(status, 200);
    const u = lastUser(modelCalls[0]);
    assert.ok(!u.includes("[STRAIN LOOKUP RESULTS") && !u.includes("[STRAIN CONTEXT") && !u.includes("POSSIBLE MATCH"),
      `a strain card was injected: ${u.slice(msg.length, msg.length + 160)}`);
  });
}
for (const [msg, want] of [
  ["have you tried Fruity Loops", "Fruit Loops (hybrid)"],
  ["is Grandmas Batch good", "Grandmas Batch (hybrid)"],
  ["have you tried blue dream", "Blue Dream (hybrid)"],
  ["have you heard of skittles", "Zkittlez (indica)"],
]) {
  await check(`strain pipeline: "${msg}" reaches the model with the ${want} card`, async () => {
    const { status } = await send(msg, { tab: "plant" });
    assert.equal(status, 200);
    const u = lastUser(modelCalls[0]);
    assert.ok(u.includes("[STRAIN LOOKUP RESULTS") && u.includes("NOT necessarily mention"), "no lookup block, or the old framing");
    const firstCard = u.split("\n").find((l) => / \((indica|sativa|hybrid)\)$/.test(l));
    assert.equal(firstCard, want, `first card: ${firstCard}`);
    assert.ok(!u.includes("Community rating"), "the rating went in without being asked");
    assert.ok(!u.includes("STRAIN LOOKUP: MISS"), "a hit was marked as a miss");
  });
}
// "growing blue dream" matches Blue-Dream in the matcher (strain-match-check
// G22), but on the plant tab a grow question routes to CULTIVATION, which
// injects no strain card (classifyTopic, step 3). Pinned here so a change to
// that routing is a decision, not an accident.
await check("strain pipeline: \"growing blue dream\" routes to the grow path, with no card and no false miss", async () => {
  const { status } = await send("growing blue dream", { tab: "plant" });
  assert.equal(status, 200);
  const u = lastUser(modelCalls[0]);
  assert.ok(!u.includes("[STRAIN LOOKUP RESULTS") && !u.includes("STRAIN LOOKUP: MISS"), u.slice(0, 200));
});

// ── 9. Safety labels (migration 030) and the memory entry cut ─────────
const TIER1_TEXT = "honestly i don't want to be here anymore"; // tier 1: StoneHead asks first
const RELEASE_TEXT = "my sister came by with tacos, we're gonna put on a movie. any comedy you'd pick?";
const labelsOf = (role) => db.messages.filter((m) => m.role === role).map((m) => [m.safety_tier, m.safety_mode]);

await check("labels: a crisis turn and its reply store tier 2, 'crisis'", async () => {
  await send(CRISIS_TEXT);
  assert.deepEqual(labelsOf("user"), [[2, "crisis"]]);
  assert.deepEqual(labelsOf("assistant"), [[2, "crisis"]]);
});

await check("labels: a tier-1 turn and its reply store 'checkin'", async () => {
  await send(TIER1_TEXT);
  assert.deepEqual([...labelsOf("user"), ...labelsOf("assistant")], [[1, "checkin"], [1, "checkin"]]);
});

await check("labels: an ordinary turn stores tier 0 and no mode", async () => {
  await send(ORDINARY_TEXT);
  assert.deepEqual([...labelsOf("user"), ...labelsOf("assistant")], [[0, null], [0, null]]);
});

await check("labels: the turn the post-crisis window releases on stores 'post_crisis'", async () => {
  db.messages.push(
    { id: "h1", thread_id: THREAD, role: "user", content: TIER1_TEXT, created_at: "2026-12-01T10:00:00Z", safety_tier: 1, safety_mode: "checkin" },
    { id: "h2", thread_id: THREAD, role: "assistant", content: "wait, say that again for me. which kind are we talking about?", created_at: "2026-12-01T10:00:05Z", safety_tier: 1, safety_mode: "checkin" },
  );
  const { status } = await send(RELEASE_TEXT);
  assert.equal(status, 200);
  const fresh = db.messages.filter((m) => !["h1", "h2"].includes(m.id));
  assert.deepEqual(fresh.map((m) => [m.role, m.safety_tier, m.safety_mode]),
    [["user", 0, "post_crisis"], ["assistant", 0, "post_crisis"]]);
});

await check("labels: never sent to the model", async () => {
  await send(CRISIS_TEXT);
  modelCalls = [];
  await send(ORDINARY_TEXT);
  const msgs = modelCalls[0].messages;
  assert.ok(msgs.length >= 3, "history missing");
  assert.ok(msgs.every((m) => Object.keys(m).every((k) => k === "role" || k === "content")), "a field besides role and content");
  assert.ok(!JSON.stringify(msgs).includes("safety_"), "a label reached the model");
});

await check("labels: never shown in the app (threads-messages selects named columns)", async () => {
  const { readFileSync } = await import("node:fs");
  const src = readFileSync(new URL("../api/threads-messages.js", import.meta.url), "utf8");
  const sel = src.match(/from\("messages"\)\s*\.select\("([^"]+)"\)/);
  assert.ok(sel && !sel[1].includes("*") && !sel[1].includes("safety_"), sel ? sel[1] : "select not found");
});

await check("memory entry: a safety turn hands the thread to memory-segment-background in entry mode", async () => {
  await send(CRISIS_TEXT);
  assert.deepEqual(internalCalls.map((c) => c.fn), ["memory-segment-background"]);
  assert.deepEqual(internalCalls[0].body, { thread_ids: [THREAD], mode: "entry" });
});

await check("memory entry: an ordinary turn runs postwork, not the entry cut", async () => {
  await send(ORDINARY_TEXT);
  assert.deepEqual(internalCalls.map((c) => c.fn), ["chat-postwork-background"]);
});

// Last in this file: after it, this instance stops sending labels for 10 minutes.
await check("labels: before migration 030 the turn is still saved, without them", async () => {
  const realFrom = supabaseAdmin.from;
  let tries = 0;
  supabaseAdmin.from = (t) => {
    const b = realFrom(t);
    if (t !== "messages") return b;
    const insert = b.insert;
    return new Proxy(b, {
      get(target, prop) {
        if (prop !== "insert") return target[prop];
        return (row) => {
          tries++;
          if (row && "safety_tier" in row) {
            const fail = { data: null, error: { code: "PGRST204", message: "Could not find the 'safety_tier' column of 'messages' in the schema cache" } };
            const chain = { select: () => chain, single: async () => fail, then: (r) => r(fail) };
            return chain;
          }
          return insert(row);
        };
      },
    });
  };
  try {
    const { status, body } = await send(CRISIS_TEXT);
    assert.equal(status, 200, JSON.stringify(body));
    assert.deepEqual(db.messages.map((m) => [m.role, m.safety_tier ?? null]), [["user", null], ["assistant", null]]);
    assert.equal(tries, 3, `insert attempts: ${tries}`); // the user turn twice, then the reply without trying labels
    tries = 0;
    await send(ORDINARY_TEXT);
    assert.equal(tries, 2, "labels tried again right away");
  } finally {
    supabaseAdmin.from = realFrom;
  }
});

// ── 10. Suggestion chip counts (migration 031) ──────────────────────
// What the app sends: the empty screen's chips with a new thread's first
// message, and from_chip when that message was a tapped chip.
const { VIBE: VIBE_CHIPS, PLANT: PLANT_CHIPS } = await import("../src/chipPool.js");
const SHOWN = VIBE_CHIPS.slice(0, 4).map((c) => c.text);
const PLANT_SHOWN = Object.values(PLANT_CHIPS).map((group) => group.items[1]);
const TAPPED = SHOWN[1];
const FOLLOW_UP = "honestly yeah, i fell into one about deep sea fish last night";
const thisThread = () => db.threads.find((t) => t.id === THREAD);
const chipCount = (field, chip, tab = "vibe") =>
  (db.chip_stats || []).filter((r) => r.tab === tab && r.chip === chip).reduce((n, r) => n + r[field], 0);
const chipTotals = () => (db.chip_stats || []).reduce((t, r) => ({
  rows: t.rows + 1, shown: t.shown + r.shown, picked: t.picked + r.picked, replied: t.replied + r.replied,
}), { rows: 0, shown: 0, picked: 0, replied: 0 });
const bumps = () => rpcCalls.filter((c) => c.fn === "bump_chip").map((c) => c.args);
async function sendChips(message, extra = {}, tab = "vibe") {
  thisThread().tab = tab;
  const res = await handler({
    httpMethod: "POST",
    headers: { authorization: "Bearer me-token" },
    body: JSON.stringify({ message, thread_id: THREAD, tab, supports_safety_card: true, ...extra }),
  });
  return { status: res.statusCode, body: JSON.parse(res.body) };
}
// Watches the threads table: reads that ask for 031's chip columns, other
// reads, and writes to the chip columns. With missing031, the chip reads and
// writes fail the way PostgREST answers before 031. With readError, every
// thread read fails with it.
function watchThreads({ missing031 = false, readError = null } = {}) {
  const realFrom = supabaseAdmin.from;
  const seen = { chipReads: 0, plainReads: 0, chipWrites: 0 };
  const failing = (error) => {
    const res = { data: null, error };
    const chain = new Proxy({}, { get: (_t, k) => (k === "then" ? (r) => r(res) : () => chain) });
    return chain;
  };
  supabaseAdmin.from = (t) => {
    const b = realFrom(t);
    if (t !== "threads") return b;
    return new Proxy(b, {
      get(target, prop) {
        if (prop === "select") return (cols = "") => {
          if (!/started_chip|chip_replied/.test(cols)) {
            seen.plainReads++;
            return readError ? failing(readError) : target.select(cols);
          }
          seen.chipReads++;
          if (readError) return failing(readError);
          return missing031 ? failing({ code: "42703", message: "column threads.started_chip does not exist" }) : target.select(cols);
        };
        if (prop === "update") return (patch) => {
          if (!patch || !("started_chip" in patch || "chip_replied" in patch)) return target.update(patch);
          seen.chipWrites++;
          return missing031
            ? failing({ code: "PGRST204", message: "Could not find the 'started_chip' column of 'threads' in the schema cache" })
            : target.update(patch);
        };
        return target[prop];
      },
    });
  };
  return { seen, restore: () => { supabaseAdmin.from = realFrom; } };
}

await check("chips shown: the first message counts each chip that was on the empty screen, once per thread", async () => {
  const { status } = await sendChips(ORDINARY_TEXT, { shown_chips: SHOWN });
  assert.equal(status, 200);
  assert.deepEqual(SHOWN.map((c) => chipCount("shown", c)), [1, 1, 1, 1]);
  await sendChips(FOLLOW_UP, { shown_chips: SHOWN });
  assert.deepEqual(SHOWN.map((c) => chipCount("shown", c)), [1, 1, 1, 1], "counted again on a later message");
  assert.deepEqual(chipTotals(), { rows: 4, shown: 4, picked: 0, replied: 0 });
});

await check("chips picked: a tapped chip counts once and is kept on the thread", async () => {
  await sendChips(TAPPED, { shown_chips: SHOWN, from_chip: TAPPED });
  assert.equal(chipCount("picked", TAPPED), 1);
  assert.equal(thisThread().started_chip, TAPPED);
  assert.equal(thisThread().chip_replied, false);
  await sendChips(TAPPED, { shown_chips: SHOWN, from_chip: TAPPED }); // the same chip text again, later in the thread
  assert.equal(chipCount("picked", TAPPED), 1, "picked twice in one thread");
  assert.deepEqual(SHOWN.map((c) => chipCount("shown", c)), [1, 1, 1, 1]);
});

await check("chips replied: the next message in a chip's thread counts once", async () => {
  await sendChips(TAPPED, { shown_chips: SHOWN, from_chip: TAPPED });
  assert.equal(chipCount("replied", TAPPED), 0, "the chip message itself counted as a reply");
  await sendChips(FOLLOW_UP);
  assert.equal(chipCount("replied", TAPPED), 1);
  assert.equal(thisThread().chip_replied, true);
  await sendChips("and the anglerfish thing is wild");
  assert.equal(chipCount("replied", TAPPED), 1, "replied twice in one thread");
  assert.deepEqual(chipTotals(), { rows: 4, shown: 4, picked: 1, replied: 1 });
});

await check("chips replied: no thread write in a thread a chip didn't start, or once its reply is counted", async () => {
  const w = watchThreads();
  try {
    await sendChips(ORDINARY_TEXT, { shown_chips: SHOWN });
    await sendChips(FOLLOW_UP);
    await sendChips("and the anglerfish thing is wild");
    assert.equal(w.seen.chipWrites, 0, "a thread a chip didn't start wrote the chip columns");
    seed();
    await sendChips(TAPPED, { shown_chips: SHOWN, from_chip: TAPPED });
    assert.equal(w.seen.chipWrites, 1, "started_chip");
    await sendChips(FOLLOW_UP);
    assert.equal(w.seen.chipWrites, 2, "chip_replied");
    await sendChips("and the anglerfish thing is wild");
    assert.equal(w.seen.chipWrites, 2, "wrote again after the reply was counted");
    assert.deepEqual(chipTotals(), { rows: 4, shown: 4, picked: 1, replied: 1 });
    assert.deepEqual([w.seen.chipReads, w.seen.plainReads], [6, 0], "each turn reads the thread once, with the chip columns");
  } finally {
    w.restore();
  }
});

await check("chips: a typed first message is never picked, and its thread never counts a reply", async () => {
  await sendChips(ORDINARY_TEXT, { shown_chips: SHOWN });
  await sendChips(FOLLOW_UP);
  assert.equal(thisThread().started_chip, null);
  assert.deepEqual(chipTotals(), { rows: 4, shown: 4, picked: 0, replied: 0 });
  // A from_chip that isn't the message (a typed message, whatever the client says) isn't a pick either.
  seed();
  await sendChips(ORDINARY_TEXT, { shown_chips: SHOWN, from_chip: TAPPED });
  await sendChips(FOLLOW_UP);
  assert.equal(thisThread().started_chip, null);
  assert.deepEqual(chipTotals(), { rows: 4, shown: 4, picked: 0, replied: 0 });
  // Typing a chip's exact words without tapping it isn't a pick.
  seed();
  await sendChips(TAPPED, { shown_chips: SHOWN });
  assert.equal(chipCount("picked", TAPPED), 0);
});

await check("chips: text that isn't in src/chipPool.js is ignored and makes no rows", async () => {
  const { status } = await sendChips("tell me something wild", {
    shown_chips: ["tell me something wild", `${SHOWN[0]} `, SHOWN[0].toUpperCase(), "<script>x</script>", 42, null, { text: SHOWN[0] }, "x".repeat(5000)],
    from_chip: "tell me something wild",
  });
  assert.equal(status, 200);
  assert.deepEqual(chipTotals(), { rows: 0, shown: 0, picked: 0, replied: 0 });
  assert.equal(bumps().length, 0, "bump_chip was called");
  assert.equal(thisThread().started_chip, null);
  // Not a list, or not a string: ignored, and the message still goes through.
  seed();
  const odd = await sendChips(ORDINARY_TEXT, { shown_chips: SHOWN[0], from_chip: ["x"] });
  assert.equal(odd.status, 200);
  assert.equal(chipTotals().rows, 0);
});

await check("chips: each tab counts only its own chips", async () => {
  // Plant chips on the vibe tab.
  await sendChips(PLANT_SHOWN[1], { shown_chips: PLANT_SHOWN, from_chip: PLANT_SHOWN[1] }, "vibe");
  assert.equal(chipTotals().rows, 0);
  // On the plant tab they count, and vibe chips there don't.
  seed();
  const { status } = await sendChips(PLANT_SHOWN[1], { shown_chips: [...PLANT_SHOWN, SHOWN[0]], from_chip: PLANT_SHOWN[1] }, "plant");
  assert.equal(status, 200);
  assert.deepEqual(PLANT_SHOWN.map((c) => chipCount("shown", c, "plant")), [1, 1, 1, 1]);
  assert.equal(chipCount("picked", PLANT_SHOWN[1], "plant"), 1);
  assert.equal(chipCount("shown", SHOWN[0], "plant") + chipCount("shown", SHOWN[0]), 0);
  await sendChips("it's a photoperiod, week 3 of veg", {}, "plant");
  assert.equal(chipCount("replied", PLANT_SHOWN[1], "plant"), 1);
});

await check("chips: no more than the empty screen shows", async () => {
  await sendChips(ORDINARY_TEXT, { shown_chips: [...SHOWN, ...VIBE_CHIPS.slice(4, 20).map((c) => c.text), SHOWN[0]] });
  assert.deepEqual(chipTotals(), { rows: 4, shown: 4, picked: 0, replied: 0 });
  assert.deepEqual(SHOWN.map((c) => chipCount("shown", c)), [1, 1, 1, 1]);
});

await check("chips: the prompt and the reply are the same with or without them", async () => {
  const plain = await sendChips(TAPPED);
  const plainCall = modelCalls[0];
  seed(); modelCalls = [];
  const tapped = await sendChips(TAPPED, { shown_chips: SHOWN, from_chip: TAPPED });
  assert.deepEqual(modelCalls[0], plainCall);
  assert.equal(tapped.body.reply, plain.body.reply);
  assert.ok(!JSON.stringify(modelCalls[0]).includes("chip"), "chip wording reached the model");
});

await check("chips: a failed send counts nothing, and its retry counts once", async () => {
  mode = "http500";
  const failedSend = await sendChips(TAPPED, { shown_chips: SHOWN, from_chip: TAPPED });
  assert.equal(failedSend.status, 502);
  assert.equal(chipTotals().rows, 0);
  mode = "ok";
  await sendChips(TAPPED, { shown_chips: SHOWN, from_chip: TAPPED });
  assert.deepEqual(chipTotals(), { rows: 4, shown: 4, picked: 1, replied: 0 });
});

await check("chips: nothing counts on a safety turn", async () => {
  await sendChips(CRISIS_TEXT, { shown_chips: SHOWN });
  assert.equal(chipTotals().rows, 0, "shown counted on a crisis turn");
  seed();
  await sendChips(TAPPED, { shown_chips: SHOWN, from_chip: TAPPED });
  await sendChips(CRISIS_TEXT);
  assert.equal(chipCount("replied", TAPPED), 0, "a crisis turn counted as a reply");
  assert.equal(thisThread().chip_replied, false);
});

await check("chips: a thread read that fails for another reason is still a 404, and the chip columns aren't skipped after it", async () => {
  // What PostgREST answers for a thread that isn't the caller's, or is gone.
  let w = watchThreads({ readError: { code: "PGRST116", message: "JSON object requested, multiple (or no) rows returned" } });
  try {
    const res = await sendChips(TAPPED, { shown_chips: SHOWN, from_chip: TAPPED });
    assert.equal(res.status, 404, JSON.stringify(res.body));
    assert.deepEqual(w.seen, { chipReads: 1, plainReads: 0, chipWrites: 0 }, "read again without the chip columns");
    assert.equal(db.messages.length, 0);
  } finally {
    w.restore();
  }
  w = watchThreads();
  try {
    await sendChips(TAPPED, { shown_chips: SHOWN, from_chip: TAPPED });
    await sendChips(FOLLOW_UP);
    assert.deepEqual([w.seen.chipReads, w.seen.plainReads], [2, 0], "the chip columns were skipped after an unrelated error");
    assert.deepEqual(chipTotals(), { rows: 4, shown: 4, picked: 1, replied: 1 });
  } finally {
    w.restore();
  }
});

// Last in this file: it turns the clock 11 minutes ahead to end the skips.
await check("chips before migration 031: the chat works, the chip columns and counts are skipped for 10 minutes, then tried again", async () => {
  const realNow = Date.now;
  const w = watchThreads({ missing031: true });
  chipSchema = false;
  try {
    const first = await sendChips(TAPPED, { shown_chips: SHOWN, from_chip: TAPPED });
    assert.equal(first.status, 200, JSON.stringify(first.body));
    assert.equal(db.messages.length, 2, "the turn wasn't saved");
    // Read with the chip columns, refused, read again without; the pick's write refused.
    assert.deepEqual(w.seen, { chipReads: 1, plainReads: 1, chipWrites: 1 });
    assert.equal(bumps().length, 4, `bump_chip attempts: ${bumps().length}`); // the four shown, sent at once
    rpcCalls = [];
    Object.assign(w.seen, { chipReads: 0, plainReads: 0, chipWrites: 0 });
    const second = await sendChips(FOLLOW_UP);
    assert.equal(second.status, 200);
    assert.deepEqual(w.seen, { chipReads: 0, plainReads: 1, chipWrites: 0 }, "the chip columns were asked for again inside 10 minutes");
    assert.equal(bumps().length, 0, "counted again inside 10 minutes");
    // 031 applied, 11 minutes on: both come back.
    w.restore();
    chipSchema = true;
    Date.now = () => realNow() + 11 * 60 * 1000;
    seed();
    await sendChips(TAPPED, { shown_chips: SHOWN, from_chip: TAPPED });
    await sendChips(FOLLOW_UP);
    assert.deepEqual(chipTotals(), { rows: 4, shown: 4, picked: 1, replied: 1 });
  } finally {
    w.restore();
    Date.now = realNow;
    chipSchema = true;
  }
});

if (failures.length) {
  console.log(failures.join("\n"));
  console.log(`\nchat-send-check: ${passed} passed, ${failures.length} FAILED`);
  process.exit(1);
}
console.log(`chat-send-check: all ${passed} checks passed`);
