// scripts/update-notice-check.mjs
// The one-time notice and update emails (migration 032): run with
//   node scripts/update-notice-check.mjs        (also in `npm run check`)
// Stubbed Supabase (an in-memory users table), stubbed email, no network.
//
// Pins: the notice shows once per account, so it stays gone after a reload and
// on a second device; "no thanks" never opts in; the switch sets and clears
// notify_updates_at; the unsubscribe link only ever turns emails off, for its
// own account, and opening it changes nothing until the button (or a mail
// app's one-click) posts; the sender needs the internal secret, emails only
// opted-in accounts, paced, with each person's own link; everything degrades
// quietly without 032; and no em dashes in any of the copy.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

process.env.SUPABASE_URL ||= "https://test.supabase.co";
process.env.SUPABASE_ANON_KEY ||= "test-anon-key";
process.env.SUPABASE_SERVICE_ROLE_KEY ||= "test-service-key";
process.env.AI_MODEL ||= "test/model";
process.env.OPENROUTER_API_KEY ||= "test-key";
const SECRET = "test-internal-secret";
process.env.INTERNAL_TASK_SECRET = SECRET;
delete process.env.UPDATES_EMAIL_FROM;
delete process.env.SUPPORT_EMAIL_TO;

const { supabase, supabaseAdmin } = await import("../lib/supabase.js");
const { setEmailSenderForTests } = await import("../lib/email.js");
const { NOTICE_ID, NOTICE_COPY, NOTIFY_SETTING_LABEL } = await import("../src/notice.js");
const { unsubscribeToken, verifyUnsubscribeToken, emailFooter } = await import("../lib/updateEmails.js");
const { handler: profileGet } = await import("../api/profile-get.js");
const { handler: settings } = await import("../api/profile-settings.js");
const { handler: unsubscribe, PAGES } = await import("../api/updates-unsubscribe.js");
const { handler: sender, setTimingForTests } = await import("../api/updates-send.js");

const A = "00000000-0000-4000-8000-00000000000a";
const B = "00000000-0000-4000-8000-00000000000b";
const C = "00000000-0000-4000-8000-00000000000c";
const D = "00000000-0000-4000-8000-00000000000d";
// Two devices for A (a phone and a laptop), one for B.
const SESSIONS = { "phone-a": A, "laptop-a": A, "tok-b": B };
supabase.auth.getUser = async (t) =>
  SESSIONS[t] ? { data: { user: { id: SESSIONS[t] } }, error: null } : { data: { user: null }, error: { message: "bad" } };

// ── An in-memory users table ────────────────────────────────────────
// Enough of supabase-js for the code under test: select (with a head count),
// update, eq, gt, not(col, "is", null), order, limit, single, maybeSingle, and
// awaiting the builder. Other tables read as empty. With missing032 the two
// new columns don't exist, reported the way PostgREST does (42703 when a read
// or a filter names one, PGRST204 when an update writes one).
const NEW_COLS = ["notice_seen", "notify_updates_at"];
let users = [], missing032 = false;
const user = (id, extra = {}) => ({
  id, email: `${id.slice(-1)}@example.com`, username: `user-${id.slice(-1)}`, is_subscribed: false, age_verified: true,
  daily_message_count: 0, tos_version: null, notice_seen: null, notify_updates_at: null, ...extra,
});
const row = (id) => users.find((u) => u.id === id);

supabaseAdmin.rpc = async () => ({ data: null, error: null });
supabaseAdmin.from = (table) => {
  const st = { op: "select", cols: "*", head: false, patch: null, filters: [], named: [], order: null, limit: null, mode: null };
  const b = {
    select(cols = "*", opts = {}) { st.cols = cols; st.head = !!opts?.head; return b; },
    update(patch) { st.op = "update"; st.patch = patch; return b; },
    eq(c, v) { st.named.push(c); st.filters.push((r) => r[c] === v); return b; },
    gt(c, v) { st.named.push(c); st.filters.push((r) => r[c] > v); return b; },
    not(c, op, v) { assert.ok(op === "is" && v === null, "only not(col, 'is', null) is faked"); st.named.push(c); st.filters.push((r) => r[c] != null); return b; },
    order(c, o = {}) { st.order = [c, o.ascending !== false]; return b; },
    limit(n) { st.limit = n; return b; },
    single() { st.mode = "single"; return run(); },
    maybeSingle() { st.mode = "maybe"; return run(); },
    then(ok, bad) { return run().then(ok, bad); },
  };
  async function run() {
    if (table !== "users") return st.mode ? { data: null, error: null } : { data: [], error: null, count: 0 };
    if (missing032) {
      const written = st.op === "update" ? Object.keys(st.patch).find((k) => NEW_COLS.includes(k)) : null;
      if (written) return { data: null, error: { code: "PGRST204", message: `Could not find the '${written}' column of 'users' in the schema cache` } };
      const read = NEW_COLS.find((c) => st.cols.includes(c) || st.named.includes(c));
      if (read) return { data: null, count: null, error: { code: "42703", message: `column users.${read} does not exist` } };
    }
    let rows = users.filter((r) => st.filters.every((f) => f(r)));
    if (st.op === "update") { for (const r of rows) Object.assign(r, structuredClone(st.patch)); return { data: null, error: null }; }
    if (st.head) return { data: null, count: rows.length, error: null };
    if (st.order) { const [c, asc] = st.order; rows = [...rows].sort((x, y) => (x[c] < y[c] ? -1 : x[c] > y[c] ? 1 : 0) * (asc ? 1 : -1)); }
    if (st.limit != null) rows = rows.slice(0, st.limit);
    const cols = st.cols === "*" ? null : st.cols.split(",").map((c) => c.trim());
    const data = rows.map((r) => (cols ? Object.fromEntries(cols.map((c) => [c, r[c] ?? null])) : { ...r }));
    if (st.mode === "single") return data.length === 1 ? { data: data[0], error: null } : { data: null, error: { code: "PGRST116", message: "no rows" } };
    if (st.mode === "maybe") return { data: data[0] ?? null, error: null };
    return { data, error: null };
  }
  return b;
};

// ── Email and time ──────────────────────────────────────────────────
let emails = [], emailResults = [], now = 0, sleeps = [];
setEmailSenderForTests(async (payload, opts) => {
  emails.push({ ...payload, idempotencyKey: opts?.idempotencyKey, at: now });
  now += 100; // Resend takes a moment
  return emailResults.length ? emailResults.shift() : { ok: true, id: `em_${emails.length}` };
});
setTimingForTests({ now: () => now, sleep: async (ms) => { sleeps.push(ms); now += ms; } });

let logs = [];
const quiet = async (fn) => {
  const [e, l] = [console.error, console.log];
  console.error = (...a) => logs.push(a.join(" "));
  console.log = (...a) => logs.push(a.join(" "));
  try { return await fn(); } finally { console.error = e; console.log = l; }
};
const reset = () => {
  users = [user(A), user(B)];
  missing032 = false; emails = []; emailResults = []; now = 0; sleeps = []; logs = [];
  process.env.INTERNAL_TASK_SECRET = SECRET;
};

const getProfile = async (token) => {
  const res = await quiet(() => profileGet({ httpMethod: "GET", headers: { authorization: `Bearer ${token}` } }));
  assert.equal(res.statusCode, 200, `profile/get: ${res.body}`);
  return JSON.parse(res.body);
};
const save = (token, body) => quiet(() => settings({
  httpMethod: "POST", headers: token ? { authorization: `Bearer ${token}` } : {}, body: JSON.stringify(body),
}));
const unsub = (method, t, extra = {}) => quiet(() => unsubscribe({ httpMethod: method, headers: {}, queryStringParameters: t === undefined ? {} : { t }, ...extra }));
const SITE = "https://stoneheadai.com";
const send = (body, { secret = SECRET, method = "POST", rawUrl = `${SITE}/.netlify/functions/updates-send` } = {}) => quiet(() => sender({
  httpMethod: method, rawUrl, headers: secret === null ? {} : { "x-internal-secret": secret }, body: JSON.stringify(body),
}));
const MAIL = { campaign: "2026-12-brain-work-done", subject: "we're done tinkering", text: "the brain work is done. come say hi." };
const optIn = (...ids) => ids.forEach((id) => { row(id).notify_updates_at = "2026-12-08T10:00:00.000Z"; });
const linkIn = (email) => email.text.match(/unsubscribe: (\S+)/)?.[1];
const tokenOf = (link) => new URL(link).searchParams.get("t");

let passed = 0;
const failures = [];
async function check(name, fn) {
  reset();
  try { await fn(); passed++; }
  catch (e) { failures.push(`  FAIL ${name}\n       ${String(e.message).split("\n")[0]}`); }
}

// ── The notice ──────────────────────────────────────────────────────
await check("a new account gets the notice and isn't opted in", async () => {
  const p = await getProfile("phone-a");
  assert.equal(p.notice_pending, true);
  assert.equal(p.notify_updates, false);
});
await check('"no thanks" answers the notice and doesn\'t opt in', async () => {
  const res = await save("phone-a", { notice_seen: NOTICE_ID });
  assert.equal(res.statusCode, 200, res.body);
  assert.equal(row(A).notice_seen, NOTICE_ID);
  assert.equal(row(A).notify_updates_at, null);
  const p = await getProfile("phone-a");
  assert.equal(p.notice_pending, false);
  assert.equal(p.notify_updates, false);
});
await check("shows once: after an answer it stays gone on a reload, and on a second device", async () => {
  assert.equal((await getProfile("laptop-a")).notice_pending, true, "the laptop sees it before the answer");
  await save("phone-a", { notice_seen: NOTICE_ID });
  assert.equal((await getProfile("phone-a")).notice_pending, false, "phone, reloaded");
  assert.equal((await getProfile("phone-a")).notice_pending, false, "phone, reloaded again");
  assert.equal((await getProfile("laptop-a")).notice_pending, false, "laptop");
});
await check("one account's answer doesn't answer it for another", async () => {
  await save("phone-a", { notice_seen: NOTICE_ID });
  assert.equal((await getProfile("tok-b")).notice_pending, true);
  assert.equal(row(B).notice_seen, null);
});
await check('"yes, email me" answers the notice and opts in, stamped now', async () => {
  const before = Date.now();
  const res = await save("tok-b", { notice_seen: NOTICE_ID, notify_updates: true });
  assert.equal(res.statusCode, 200, res.body);
  assert.equal(row(B).notice_seen, NOTICE_ID);
  const at = Date.parse(row(B).notify_updates_at);
  assert.ok(at >= before - 1000 && at <= Date.now() + 1000, `notify_updates_at ${row(B).notify_updates_at}`);
  const p = await getProfile("tok-b");
  assert.equal(p.notice_pending, false);
  assert.equal(p.notify_updates, true);
});
await check('"no thanks" leaves someone who turned the switch on still opted in', async () => {
  await save("phone-a", { notify_updates: true });
  const stamped = row(A).notify_updates_at;
  await save("phone-a", { notice_seen: NOTICE_ID });
  assert.equal(row(A).notify_updates_at, stamped);
});
await check("an old or made-up notice id is refused, and nothing is written", async () => {
  for (const id of ["2026-11-older", "", null, 42, NOTICE_ID + " "]) {
    const res = await save("phone-a", { notice_seen: id });
    assert.equal(res.statusCode, 400, `${JSON.stringify(id)}: ${res.body}`);
  }
  assert.equal(row(A).notice_seen, null);
});
await check("a new NOTICE_ID shows again to someone who answered an older one", async () => {
  row(A).notice_seen = "2026-11-older";
  assert.equal((await getProfile("phone-a")).notice_pending, true);
});
await check("no session, nothing written", async () => {
  assert.equal((await save(null, { notice_seen: NOTICE_ID, notify_updates: true })).statusCode, 401);
  assert.equal((await save("stale", { notice_seen: NOTICE_ID })).statusCode, 401);
  assert.equal(row(A).notice_seen, null);
  assert.equal(row(A).notify_updates_at, null);
});

// ── The switch ──────────────────────────────────────────────────────
await check("the switch: on stamps notify_updates_at, off clears it", async () => {
  assert.equal((await save("phone-a", { notify_updates: true })).statusCode, 200);
  assert.ok(!Number.isNaN(Date.parse(row(A).notify_updates_at)));
  assert.equal((await getProfile("laptop-a")).notify_updates, true);
  assert.equal((await save("laptop-a", { notify_updates: false })).statusCode, 200);
  assert.equal(row(A).notify_updates_at, null);
  assert.equal((await getProfile("phone-a")).notify_updates, false);
  assert.equal(row(A).notice_seen, null, "the switch doesn't answer the notice");
});
await check("the switch takes only true or false", async () => {
  for (const v of ["yes", 1, null, "true"]) assert.equal((await save("phone-a", { notify_updates: v })).statusCode, 400, JSON.stringify(v));
  assert.equal(row(A).notify_updates_at, null);
});
await check("the columns can't be written directly through the settings API", async () => {
  const res = await save("phone-a", { notify_updates_at: "2030-01-01T00:00:00Z", notice_seen_at: "x" });
  assert.equal(res.statusCode, 400);
  assert.equal(row(A).notify_updates_at, null);
  await save("phone-a", { notice_seen: NOTICE_ID, notify_updates_at: "2030-01-01T00:00:00Z" });
  assert.equal(row(A).notice_seen, NOTICE_ID);
  assert.equal(row(A).notify_updates_at, null);
});

// ── Without migration 032 ───────────────────────────────────────────
await check("without 032: the profile still loads, with no notice and no switch", async () => {
  missing032 = true;
  const p = await getProfile("phone-a");
  assert.equal(p.username, "user-a");
  assert.equal(p.notice_pending, false);
  assert.equal(p.notify_updates, null);
});
await check("without 032: answering or switching gets a 503 and the other settings still save", async () => {
  missing032 = true;
  assert.equal((await save("phone-a", { notice_seen: NOTICE_ID })).statusCode, 503);
  assert.equal((await save("phone-a", { notify_updates: true })).statusCode, 503);
  const res = await save("phone-a", { warn_rollover: false });
  assert.equal(res.statusCode, 200, res.body);
  assert.equal(row(A).warn_rollover, false);
});
await check("without 032: the sender says so and sends nothing", async () => {
  missing032 = true;
  const dry = await send(MAIL);
  const real = await send({ ...MAIL, send: true });
  assert.equal(dry.statusCode, 503, dry.body);
  assert.equal(real.statusCode, 503, real.body);
  assert.equal(emails.length, 0);
});

// ── The unsubscribe link ────────────────────────────────────────────
await check("opening the link shows a button and changes nothing", async () => {
  optIn(B);
  const t = unsubscribeToken(B);
  const res = await unsub("GET", t);
  assert.equal(res.statusCode, 200);
  assert.match(res.headers["Content-Type"], /text\/html/);
  assert.match(res.body, new RegExp(`<form method="post" action="/api/updates/unsubscribe\\?t=${encodeURIComponent(t).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}">`));
  assert.ok(row(B).notify_updates_at, "still opted in after a GET");
});
await check("the button unsubscribes", async () => {
  optIn(B);
  const res = await unsub("POST", unsubscribeToken(B));
  assert.equal(res.statusCode, 200);
  assert.ok(res.body.includes(PAGES.done.title), res.body.slice(0, 200));
  assert.equal(row(B).notify_updates_at, null);
  assert.equal((await getProfile("tok-b")).notify_updates, false);
});
await check("a mail app's one-click unsubscribe works too (RFC 8058)", async () => {
  optIn(B);
  const res = await unsub("POST", unsubscribeToken(B), {
    headers: { "content-type": "application/x-www-form-urlencoded" }, body: "List-Unsubscribe=One-Click",
  });
  assert.equal(res.statusCode, 200);
  assert.equal(row(B).notify_updates_at, null);
});
await check("a link only ever reaches its own account", async () => {
  optIn(A, B);
  await unsub("POST", unsubscribeToken(A));
  assert.equal(row(A).notify_updates_at, null);
  assert.ok(row(B).notify_updates_at, "B untouched");
});
await check("a changed, cut-off or missing token is refused, and nothing changes", async () => {
  optIn(A, B);
  const t = unsubscribeToken(B);
  const sig = t.split(".")[1];
  for (const bad of [
    t.slice(0, -1) + (t.endsWith("A") ? "B" : "A"),   // one character changed
    t.slice(0, -5),                                      // cut off
    `${A}.${sig}`,                                       // B's signature on A's id
    B, `${B}.`, "", "garbage", undefined,
  ]) {
    for (const m of ["GET", "POST"]) {
      const res = await unsub(m, bad);
      assert.equal(res.statusCode, 400, `${m} ${bad}`);
      assert.doesNotMatch(res.body, /<form/);
    }
  }
  assert.ok(row(A).notify_updates_at && row(B).notify_updates_at);
});
await check("tokens need INTERNAL_TASK_SECRET, and one made with another secret doesn't work", async () => {
  const t = unsubscribeToken(B);
  process.env.INTERNAL_TASK_SECRET = "a-different-secret";
  assert.equal(verifyUnsubscribeToken(t), null);
  delete process.env.INTERNAL_TASK_SECRET;
  assert.equal(unsubscribeToken(B), null);
  assert.equal(verifyUnsubscribeToken(t), null);
  optIn(B);
  assert.equal((await unsub("POST", t)).statusCode, 400);
  assert.ok(row(B).notify_updates_at);
});
await check("other methods get a 405 page", async () => {
  assert.equal((await unsub("PUT", unsubscribeToken(B))).statusCode, 405);
});

// ── The sender ──────────────────────────────────────────────────────
await check("the sender needs the internal secret", async () => {
  optIn(A);
  assert.equal((await send({ ...MAIL, send: true }, { secret: null })).statusCode, 401);
  assert.equal((await send({ ...MAIL, send: true }, { secret: "wrong" })).statusCode, 401);
  assert.equal((await send({ ...MAIL, send: true }, { method: "GET" })).statusCode, 405);
  delete process.env.INTERNAL_TASK_SECRET;
  assert.equal((await send({ ...MAIL, send: true }, { secret: "" })).statusCode, 500);
  assert.equal(emails.length, 0);
});
await check("a dry run (anything but send: true) counts the opted-in and sends nothing", async () => {
  users.push(user(C), user(D, { email: null }));
  optIn(A, C, D);
  for (const extra of [{}, { send: "true" }, { send: 1 }]) {
    const res = await send({ ...MAIL, ...extra });
    assert.equal(res.statusCode, 200, res.body);
    const d = JSON.parse(res.body);
    assert.equal(d.dry_run, true);
    assert.equal(d.recipients, 3);
    assert.equal(d.text, MAIL.text + emailFooter("<unsubscribe link>"));
  }
  assert.equal(emails.length, 0);
});
await check("sending emails only the opted-in, each with their own link and one-click headers", async () => {
  users.push(user(C), user(D, { email: null }));
  optIn(A, C, D);
  const res = await send({ ...MAIL, send: true });
  assert.equal(res.statusCode, 200, res.body);
  const d = JSON.parse(res.body);
  assert.deepEqual([d.sent, d.skipped, d.failed.length, d.remaining, d.done], [2, 1, 0, 0, true]);
  assert.deepEqual(emails.map((e) => e.to), [["a@example.com"], ["c@example.com"]]);
  for (const [e, id] of [[emails[0], A], [emails[1], C]]) {
    const link = linkIn(e);
    assert.ok(link.startsWith(`${SITE}/api/updates/unsubscribe?t=`), link);
    assert.equal(verifyUnsubscribeToken(tokenOf(link)), id);
    assert.ok(e.text.startsWith(MAIL.text) && e.text.endsWith(emailFooter(link)));
    assert.equal(e.subject, MAIL.subject);
    assert.equal(e.from, "StoneHead <noreply@stoneheadai.com>");
    assert.equal(e.reply_to, "support@stoneheadai.com");
    assert.deepEqual(e.headers, { "List-Unsubscribe": `<${link}>`, "List-Unsubscribe-Post": "List-Unsubscribe=One-Click" });
    assert.equal(e.idempotencyKey, `update-email/${MAIL.campaign}/${id}`);
  }
});
await check("the link in a sent email unsubscribes that person", async () => {
  optIn(A, B);
  await send({ ...MAIL, send: true });
  const forB = emails.find((e) => e.to[0] === "b@example.com");
  await unsub("POST", tokenOf(linkIn(forB)));
  assert.equal(row(B).notify_updates_at, null);
  assert.ok(row(A).notify_updates_at);
});
await check("the links point at the site the sender was called on", async () => {
  optIn(A);
  await send({ ...MAIL, send: true }, { rawUrl: "https://deploy-preview-13--testitall.netlify.app/.netlify/functions/updates-send" });
  assert.ok(linkIn(emails[0]).startsWith("https://deploy-preview-13--testitall.netlify.app/api/updates/unsubscribe?t="), linkIn(emails[0]));
});
await check("paced: sends at least 600 ms apart, a page per call, until done, nobody twice", async () => {
  users = Array.from({ length: 30 }, (_, i) => user(`00000000-0000-4000-8000-${String(i).padStart(12, "0")}`, { email: `u${i}@example.com` }));
  optIn(...users.map((u) => u.id));
  let after = null, calls = 0;
  for (;;) {
    now = 0;
    const d = JSON.parse((await send({ ...MAIL, send: true, ...(after ? { after } : {}) })).body);
    calls++;
    assert.ok(d.sent > 0 && d.sent < 30, `sent ${d.sent} in one call`);
    if (d.done) break;
    assert.equal(d.remaining, 30 - emails.length);
    after = d.next_after;
    assert.ok(calls < 10, "too many calls");
  }
  assert.ok(calls > 1, "took more than one page");
  assert.equal(emails.length, 30);
  assert.equal(new Set(emails.map((e) => e.to[0])).size, 30);
  // The clock starts again at 0 for each call, so compare sends within a call.
  emails.forEach((e, i) => { if (i && e.at > emails[i - 1].at) assert.ok(e.at - emails[i - 1].at >= 600, `gap ${e.at - emails[i - 1].at}`); });
});
await check("a 429 waits and retries once; a second 429 is a failure and the rest carry on", async () => {
  users.push(user(C));
  optIn(A, B, C);
  emailResults = [
    { ok: false, status: 429, error: "resend 429: slow down" }, { ok: true, id: "em_a" }, // A: retried, sent
    { ok: false, status: 429, error: "resend 429: slow down" }, { ok: false, status: 429, error: "resend 429: slow down" }, // B: failed
    { ok: true, id: "em_c" }, // C
  ];
  const d = JSON.parse((await send({ ...MAIL, send: true })).body);
  assert.equal(d.sent, 2);
  assert.deepEqual(d.failed.map((f) => f.user_id), [B]);
  assert.ok(sleeps.includes(2000), JSON.stringify(sleeps));
  assert.equal(emails.length, 5);
});
await check("a 409 (Resend already has that key) counts as already sent, not a failure", async () => {
  optIn(A, B);
  emailResults = [{ ok: false, status: 409, error: "resend 409: already" }, { ok: true }];
  const d = JSON.parse((await send({ ...MAIL, send: true })).body);
  assert.deepEqual([d.sent, d.already_sent, d.failed.length], [1, 1, 0]);
});
await check("only_user_id sends to just that account, and not if it isn't opted in", async () => {
  optIn(A, B);
  let d = JSON.parse((await send({ ...MAIL, send: true, only_user_id: B })).body);
  assert.deepEqual(emails.map((e) => e.to[0]), ["b@example.com"]);
  assert.equal(d.done, true);
  row(B).notify_updates_at = null;
  emails = [];
  d = JSON.parse((await send({ ...MAIL, send: true, only_user_id: B })).body);
  assert.equal(emails.length, 0);
  assert.equal(d.sent, 0);
});
await check("the sender refuses bad input", async () => {
  optIn(A);
  for (const body of [
    { ...MAIL, campaign: "Bad Campaign!" }, { ...MAIL, campaign: "x" }, { ...MAIL, campaign: undefined },
    { ...MAIL, subject: "two\nlines" }, { ...MAIL, subject: "" }, { ...MAIL, subject: "s".repeat(151) },
    { ...MAIL, text: "  " }, { ...MAIL, after: "not-an-id" }, { ...MAIL, only_user_id: "x" },
  ]) {
    const res = await send({ ...body, send: true });
    assert.equal(res.statusCode, 400, `${JSON.stringify(body).slice(0, 80)}: ${res.body}`);
  }
  assert.equal(emails.length, 0);
});

// ── No em dashes in the copy ────────────────────────────────────────
await check("no em dashes in any of the new copy", async () => {
  const EM = "—";
  const copy = {
    ...Object.fromEntries(Object.entries(NOTICE_COPY).map(([k, v]) => [`notice.${k}`, v])),
    switch: NOTIFY_SETTING_LABEL,
    footer: emailFooter("https://x"),
  };
  for (const [k, p] of Object.entries(PAGES)) { copy[`page.${k}.title`] = p.title; copy[`page.${k}.body`] = p.body; }
  optIn(B);
  for (const [m, t] of [["GET", unsubscribeToken(B)], ["POST", unsubscribeToken(B)], ["GET", "bad"], ["PUT", "x"]]) {
    copy[`html ${m} ${t.slice(0, 5)}`] = (await unsub(m, t)).body;
  }
  const policy = readFileSync(new URL("../docs/privacy-policy.md", import.meta.url), "utf8");
  copy.privacy = policy.match(/\*\*Update emails\*\*[\s\S]*?\n\n/)?.[0] || "(missing)";
  copy.privacyResend = policy.split("\n").find((l) => l.startsWith("**Resend**")) || "(missing)";
  assert.ok(copy.privacy.includes("only for big updates") && copy.privacy.includes("unsubscribe anytime") && copy.privacy.includes("Resend"), copy.privacy);
  const app = readFileSync(new URL("../src/App.jsx", import.meta.url), "utf8");
  copy.app = app.split("\n").filter((l) => /notice|NOTIFY_SETTING_LABEL|notify_updates/i.test(l)).join("\n");
  for (const f of ["../src/notice.js", "../lib/updateEmails.js", "../api/updates-unsubscribe.js", "../api/updates-send.js",
    "../scripts/send-update-email.mjs", "../supabase/migrations/032_notice_and_update_emails.sql"]) {
    copy[f] = readFileSync(new URL(f, import.meta.url), "utf8");
  }
  const hits = Object.entries(copy).filter(([, v]) => v.includes(EM)).map(([k]) => k);
  assert.deepEqual(hits, []);
  assert.equal(NOTICE_COPY.text, "heads up... we're working on my brain right now. some of my answers might come out a little off, and a few things might break while we tinker. sorry about that. if something seems weird, tap 👎 so we can fix it.");
  assert.equal(NOTICE_COPY.question, "want an email when we're done?");
  assert.deepEqual([NOTICE_COPY.yes, NOTICE_COPY.no, NOTIFY_SETTING_LABEL], ["yes, email me", "no thanks", "email me about big updates"]);
  assert.equal(NOTICE_ID, "2026-12-brain-work");
});

console.log(`update-notice-check: ${passed} passed, ${failures.length} failed`);
if (failures.length) {
  console.log(failures.join("\n"));
  process.exit(1);
}
