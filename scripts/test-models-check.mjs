// scripts/test-models-check.mjs
// The test site's model box (lib/testModels.js): run with
//   node scripts/test-models-check.mjs   (also in `npm run check`).
//
// What it keeps true:
//   1. With signups open (the live site), a typed model is ignored, never an
//      error, whatever is sent.
//   2. With signups closed (DISABLE_SIGNUP=true, the test site), a typed
//      OpenRouter id is used, a blank box means the Netlify setting, and
//      anything that isn't an id is refused with a reason.
//   3. openrouterChat reports why a model failed through onFailure, once,
//      only on failure.
// The endpoints themselves are driven in chat-send-check.mjs (chat) and
// passes-check.mjs (photo reads).

import assert from "node:assert/strict";

process.env.OPENROUTER_API_KEY = "test-key";
process.env.AI_MODEL = "primary/model";
process.env.AI_MODEL_FALLBACK = "fallback/model";

const { readTestModel, testModelError, testModelsEnabled } = await import("../lib/testModels.js");
const { openrouterChat } = await import("../lib/openrouter.js");

let passed = 0;
const failures = [];
const quiet = ["log", "warn", "error"].map((k) => [k, console[k]]);
async function check(name, fn) {
  quiet.forEach(([k]) => { console[k] = () => {}; });
  try { await fn(); passed++; }
  catch (e) { failures.push(`  FAIL ${name}\n       ${String(e.message).split("\n")[0]}`); }
  finally { quiet.forEach(([k, f]) => { console[k] = f; }); }
}
function withSignups(open, fn) {
  return async () => {
    const before = process.env.DISABLE_SIGNUP;
    if (open) delete process.env.DISABLE_SIGNUP; else process.env.DISABLE_SIGNUP = "true";
    try { await fn(); } finally {
      if (before === undefined) delete process.env.DISABLE_SIGNUP; else process.env.DISABLE_SIGNUP = before;
    }
  };
}

// ── 1. Signups open: ignored ────────────────────────────────────────
await check("signups open: the box is off", withSignups(true, () => {
  assert.equal(testModelsEnabled(), false);
}));
await check("signups open: a valid id is ignored", withSignups(true, () => {
  assert.deepEqual(readTestModel("openai/gpt-6-luna"), { model: null, error: null });
}));
await check("signups open: junk is ignored, not an error", withSignups(true, () => {
  assert.deepEqual(readTestModel("not a model"), { model: null, error: null });
  assert.deepEqual(readTestModel({ evil: true }), { model: null, error: null });
}));
await check("only the exact string \"true\" closes signups", async () => {
  for (const v of ["1", "TRUE", "yes", " true"]) {
    process.env.DISABLE_SIGNUP = v;
    assert.equal(testModelsEnabled(), false, `DISABLE_SIGNUP=${JSON.stringify(v)}`);
  }
  delete process.env.DISABLE_SIGNUP;
});

// ── 2. Signups closed: the test site ────────────────────────────────
await check("test site: an OpenRouter id is used, trimmed", withSignups(false, () => {
  assert.deepEqual(readTestModel("  openai/gpt-6-luna "), { model: "openai/gpt-6-luna", error: null });
  assert.deepEqual(readTestModel("anthropic/claude-haiku-5.5"), { model: "anthropic/claude-haiku-5.5", error: null });
  assert.deepEqual(readTestModel("deepseek/deepseek-chat:free"), { model: "deepseek/deepseek-chat:free", error: null });
}));
await check("test site: blank or missing means the Netlify setting", withSignups(false, () => {
  for (const v of [undefined, null, "", "   "]) {
    assert.deepEqual(readTestModel(v), { model: null, error: null }, JSON.stringify(v));
  }
}));
await check("test site: not an id is refused with a reason", withSignups(false, () => {
  for (const v of ["gpt-6-luna", "openai/gpt 6", "openai//x", "/x", "a/b/c", "x".repeat(60) + "/" + "y".repeat(60)]) {
    const r = readTestModel(v);
    assert.equal(r.model, null, v);
    assert.match(r.error, /^test model .*isn't an OpenRouter id/, v);
  }
  assert.match(readTestModel(42).error, /^test model has to be text/);
}));
await check("failure text starts with \"test model\" and carries the reason", () => {
  assert.equal(
    testModelError("openai/gpt-6-lune", { status: 400, message: "openai/gpt-6-lune is not a valid model ID" }),
    "test model openai/gpt-6-lune failed (400): openai/gpt-6-lune is not a valid model ID"
  );
  assert.equal(testModelError("a/b", null), "test model a/b failed: no reply");
  assert.ok(testModelError("a/b", { status: 500, message: "x".repeat(900) }).length <= 400);
});

// ── 3. openrouterChat onFailure ─────────────────────────────────────
const originalFetch = globalThis.fetch;
const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
const calls = [];
async function run(fetchImpl, config) {
  calls.length = 0;
  const reports = [];
  globalThis.fetch = async (url, init) => { calls.push(JSON.parse(init.body).model); return fetchImpl(url, init); };
  try {
    const data = await openrouterChat("typed/model", [{ role: "user", content: "hi" }], {}, {
      ...config, onFailure: (f) => reports.push(f),
    });
    return { data, reports };
  } finally { globalThis.fetch = originalFetch; }
}

await check("onFailure: a typed model with no fallback reports the HTTP reason once", async () => {
  const { data, reports } = await run(
    async () => json(400, { error: { code: 400, message: "typed/model is not a valid model ID" } }),
    { fallbackModel: null }
  );
  assert.equal(data, null);
  assert.deepEqual(calls, ["typed/model"], "no fallback model may be tried");
  assert.deepEqual(reports, [{ model: "typed/model", status: 400, message: "typed/model is not a valid model ID" }]);
});
await check("onFailure: reports the LAST attempt when the fallback fails too", async () => {
  const { reports } = await run(
    async (_u, init) => json(503, { error: { message: `${JSON.parse(init.body).model} is down` } }),
    {}
  );
  assert.deepEqual(calls, ["typed/model", "fallback/model"]);
  assert.equal(reports.length, 1);
  assert.equal(reports[0].model, "fallback/model");
  assert.equal(reports[0].message, "fallback/model is down");
});
await check("onFailure: a transport error and a blank answer both report", async () => {
  const thrown = await run(async () => { throw new Error("network down"); }, { fallbackModel: null });
  assert.deepEqual(thrown.reports, [{ model: "typed/model", status: 0, message: "network down" }]);
  const blank = await run(async () => json(200, { choices: [{ message: { content: "" }, finish_reason: "length" }] }), { fallbackModel: null });
  assert.equal(blank.reports.length, 1);
  assert.match(blank.reports[0].message, /no text \(finish_reason length\)/);
});
await check("onFailure: never called on success, and a throw inside it is swallowed", async () => {
  const ok = await run(async () => json(200, { model: "typed/model", choices: [{ message: { content: "hey" } }] }), { fallbackModel: null });
  assert.equal(ok.reports.length, 0);
  assert.equal(ok.data.choices[0].message.content, "hey");
  globalThis.fetch = async () => json(500, { error: { message: "down" } });
  try {
    const data = await openrouterChat("typed/model", [], {}, { fallbackModel: null, onFailure: () => { throw new Error("boom"); } });
    assert.equal(data, null);
  } finally { globalThis.fetch = originalFetch; }
});

if (failures.length) {
  console.log(failures.join("\n"));
  console.log(`\ntest-models-check: ${passed} passed, ${failures.length} FAILED`);
  process.exit(1);
}
console.log(`test-models-check: all ${passed} checks passed`);
