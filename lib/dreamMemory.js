// lib/dreamMemory.js
// StoneHead — the nightly dream pass (memory 2.5, Phase B, part 3)
//
// Keeps each person's facts current and clean between chats, the way
// ChatGPT's "Dreaming" and Letta's sleep-time agents do. Replaces
// consolidateMemory, whose core_memories nothing reads.
//
// For one user, one model call:
//   in:  the segment summaries written since their last dream, their current
//        facts, and today's date (an "as of" date, so the benchmark can run it
//        at each simulated day boundary)
//   out: changes to the facts. Update what changed or went stale, fix time
//        ("vet on Friday" becomes "took him to the vet" once Friday has
//        passed), add what the segment writer missed, merge duplicates, and
//        retire what a later segment contradicts. Replaced values stay in
//        history (upsert_fact / retire_fact, migration 027).
//
// What it can never do, enforced here and again in SQL:
//   - invent: every change cites the segments or facts it comes from, and any
//     number or name in a new value must appear in what it cites
//   - touch a pinned or explicit fact
//   - write anything the exclusion filter blocks, or a key off the list
// Everything it writes carries source = 'dream' and its dream_run_id; what it
// retires carries retired_by_run. dream_runs keeps one row per pass.
//
// The same worker, with mode "backfill", fills facts from existing summaries
// for recently active users, so the facts block isn't empty on launch.

import { supabaseAdmin } from "./supabase.js";
import { AI_MODEL_CONSOLIDATION } from "./config.js";
import { MEMORY_EXCLUSION_NOTE } from "./memoryFilter.js";
import { FACT_RULES, FACT_VALUE_MAX, checkFact, clauses, hasRelativeTime, localDay, normalizeFactKey, stripAdviceClauses, writeFacts } from "./userFacts.js";
import { callJsonModel } from "./memoryModel.js";

const FIRST_DREAM_WINDOW_MS = 7 * 24 * 3600 * 1000; // a user never dreamed for: the last 7 days only
const SEGMENT_LIMIT = 30;          // summaries read per pass; the rest wait for the next one
const BACKFILL_SEGMENT_LIMIT = 40; // the backfill reads the newest 40
const SUMMARY_MAX_CHARS = 1500;    // per summary, in the prompt
const CHANGE_LIMIT = 30;           // changes applied per pass
const DREAM_MAX_TOKENS = 2000;
const DAY_NAMES = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September",
  "October", "November", "December"];

const SYSTEM_PROMPT =
  "You tidy StoneHead's notes about one person overnight. StoneHead is a laid-back cannabis " +
  "companion; the person is 'they'. You get TODAY's date, their current FACTS (F1, F2, ...) and " +
  "the chat SEGMENTS written since you last looked (S1, S2, ..., oldest first, each dated). Reply " +
  "with ONLY a JSON object, no markdown:\n" +
  '{"changes": [{"op": "set", "key": "...", "value": "...", "sources": ["S2"]}, ' +
  '{"op": "retire", "key": "...", "sources": ["S3"]}]}\n\n' +
  "Make a change only when the segments call for it:\n" +
  "- set: a fact that changed, a fact the segments show that isn't in FACTS yet, or a fact whose " +
  "time has moved on. Fix time against TODAY and the segment dates: a plan for a day that has " +
  "passed becomes something that happened or was planned (\"vet visit on Friday\" written on a " +
  "Tuesday, and today is the next Monday, becomes \"had a vet visit planned for Dec 12, 2026\"). " +
  "Never claim something happened unless a segment says it did. Relative time in a fact or segment " +
  "(\"this morning\", \"yesterday\", \"next month\") counts from the date of the fact or segment " +
  "it is in, not TODAY: rewrite it as that date (\"died this morning\" in a segment dated Dec 6 " +
  "becomes \"died Dec 6, 2026\"). A date worked out that way counts as cited.\n" +
  "- retire: a fact a later segment contradicts with no new value, or a duplicate: when two keys " +
  "say the same thing, set the one to keep (merged wording) and retire the other.\n" +
  "- sources: the labels the change comes from (segments, and the fact it replaces or merges). " +
  "Required. Every name and number in a value must appear in what you cite. Never invent.\n" +
  "- Facts marked [locked] were set by the person: never set or retire them.\n" +
  "- Facts are only durable things THEY said. Never add StoneHead's advice, steps he gave, next " +
  "steps or pending checks, and never his guesses (\"likely shifts airflow\"). A change whose only " +
  "new part is one of those is thrown away.\n" +
  "- Values stay under 160 characters. To update a fact, rewrite the whole value tighter: keep what " +
  "is still true and important, drop what is stale or minor. Never append to the old value.\n" +
  "- No change is needed most nights. An empty list is fine. Don't rephrase facts that are fine.\n\n" +
  FACT_RULES + "\n\n" + MEMORY_EXCLUSION_NOTE.replace(/If the session was mostly about one of those,[\s\S]*$/,
    "These are not judgment calls and there is no exception for a detail that seems important.") +
  " The same rule applies to every fact you write.";

/**
 * Run one dream pass for one user. Never throws.
 *
 * @param {object} args
 * @param {string} args.userId
 * @param {Date|string} [args.asOf]   - "today" for fixing time; default now. The benchmark
 *                                     passes each simulated day boundary.
 * @param {"nightly"|"manual"|"backfill"} [args.mode]
 * @param {Function} [args.callModel] - stands in for callJsonModel (tests)
 * @returns {Promise<{status: string, run_id?: string, set?: number, retired?: number, refused?: string[]}>}
 *   status: empty | busy (another run for this user is going) | done | failed | error
 */
export async function runDream({ userId, asOf = null, mode = "nightly", callModel = callJsonModel }) {
  const startedAt = new Date();
  const today = asOf ? new Date(asOf) : startedAt;
  let runId = null;
  try {
    if (!userId || Number.isNaN(today.getTime())) return { status: "error" };
    const backfill = mode === "backfill";

    const { data: user } = await supabaseAdmin
      .from("users").select("id, last_dreamed_at").eq("id", userId).single();
    if (!user) return { status: "error" };

    // ── The segments to read ─────────────────────────────────────────
    // Picked by when they were WRITTEN (created_at), so a segment the sweep
    // closes after tonight's pass is still read tomorrow. Dated, for the
    // model, by when they were SAID (segment_end).
    let q = supabaseAdmin
      .from("session_memories")
      .select("id, summary, created_at, segment_end")
      .eq("user_id", userId)
      .lte("created_at", startedAt.toISOString());
    let segments;
    if (backfill) {
      const { data } = await q.order("created_at", { ascending: false }).limit(BACKFILL_SEGMENT_LIMIT);
      segments = (data || []).reverse();
    } else {
      const since = user.last_dreamed_at || new Date(startedAt.getTime() - FIRST_DREAM_WINDOW_MS).toISOString();
      const { data } = await q.gt("created_at", since).order("created_at", { ascending: true }).limit(SEGMENT_LIMIT);
      segments = data || [];
    }
    // A segment "said" after the as-of date is in the future for this pass
    // (benchmark replays): stop before it, and read it on a later pass.
    const future = segments.findIndex((s) => new Date(s.segment_end || s.created_at) > today);
    const cutShort = future >= 0 || (!backfill && segments.length >= SEGMENT_LIMIT);
    if (future >= 0) segments = segments.slice(0, future);
    // Read up to here. If the list was cut short, the next pass starts where this one stopped.
    const cursor = backfill || !cutShort
      ? startedAt.toISOString()
      : segments.length ? segments[segments.length - 1].created_at : user.last_dreamed_at;

    if (segments.length === 0) {
      if (cursor) await supabaseAdmin.from("users").update({ last_dreamed_at: cursor }).eq("id", userId);
      return { status: "empty" };
    }

    const { data: factRows } = await supabaseAdmin
      .from("user_facts")
      .select("id, fact_key, value, said_at, pinned, explicit")
      .eq("user_id", userId)
      .is("superseded_at", null)
      .order("said_at", { ascending: true })
      .limit(80);
    const facts = factRows || [];

    // One run per user at a time (migration 029): the claim locks the user
    // row, so a second invocation a second later waits, then sees this run
    // and stops. Dec 6: user ba4975ad got two runs 0.8 seconds apart.
    const { data: claimed, error: runErr } = await supabaseAdmin.rpc("claim_dream_run", {
      p_user: userId, p_mode: mode, p_as_of: today.toISOString(), p_segments: segments.length,
    });
    if (runErr) {
      console.warn("dream run claim failed:", runErr.message);
      return { status: "error" };
    }
    if (!claimed) return { status: "busy" };
    runId = claimed;

    // ── One model call ───────────────────────────────────────────────
    const { prompt, sources } = buildPrompt(today, facts, segments);
    const parsed = await callModel({
      model: AI_MODEL_CONSOLIDATION,
      system: SYSTEM_PROMPT,
      user: prompt,
      label: "dream pass",
      maxTokens: DREAM_MAX_TOKENS,
      temperature: 0.2,
    });
    if (!parsed) {
      // Cursor not moved: the same segments are read next time.
      await finishRun(runId, { status: "failed" });
      return { status: "failed", run_id: runId };
    }

    // ── Check and apply each change ──────────────────────────────────
    const changes = Array.isArray(parsed.changes) ? parsed.changes.slice(0, CHANGE_LIMIT) : [];
    const current = new Map(facts.map((f) => [f.fact_key, f]));
    const refused = [];
    let set = 0;
    let retired = 0;

    for (const c of changes) {
      const verdict = checkChange(c, current, sources);
      const keyOf = verdict.key || normalizeFactKey(c?.key) || String(c?.key ?? "").slice(0, 60) || null;
      if (verdict.refused) { refused.push(refusal(keyOf, verdict.refused, c?.value)); continue; }

      if (verdict.op === "retire") {
        const { data: ok, error } = await supabaseAdmin.rpc("retire_fact", {
          p_user: userId, p_key: verdict.key, p_source: backfill ? "backfill" : "dream", p_run: runId,
        });
        if (error) { console.warn("retire_fact error:", error.message); refused.push({ key: verdict.key, reason: "db" }); continue; }
        if (ok) { retired++; current.delete(verdict.key); } else refused.push({ key: verdict.key, reason: "locked" });
        continue;
      }

      // Backfill dates a fact by the newest segment it came from; the dream pass by its as-of date.
      const saidAt = backfill ? verdict.saidAt || today.toISOString() : today.toISOString();
      const { written, refused: r } = await writeFacts({
        userId,
        facts: [{ key: verdict.key, value: verdict.value }],
        source: backfill ? "backfill" : "dream",
        saidAt,
        refDate: verdict.refDate || saidAt,
        runId,
        current: [...current.values()],
      });
      refused.push(...r.map((reason) => refusal(verdict.key, reason, verdict.value)));
      if (written.length) {
        set++;
        current.set(verdict.key, { fact_key: verdict.key, value: verdict.value, pinned: false, explicit: false });
      }
    }

    // Facts still holding relative time ("died this morning", written before
    // dates were required) that no change above touched: rewritten as dates,
    // from when each was said. No model involved.
    for (const f of [...current.values()]) {
      if (f.pinned || f.explicit || !f.said_at || !hasRelativeTime(f.value)) continue;
      const { written, refused: r } = await writeFacts({
        userId,
        facts: [{ key: f.fact_key, value: f.value }],
        source: backfill ? "backfill" : "dream",
        saidAt: f.said_at,
        refDate: f.said_at,
        runId,
        current: [...current.values()],
      });
      refused.push(...r.map((reason) => refusal(f.fact_key, reason, f.value)));
      if (written.length) set++;
    }

    await finishRun(runId, { status: "done", facts_set: set, facts_retired: retired, facts_refused: refused.length, refused });
    await supabaseAdmin.from("users").update({ last_dreamed_at: cursor }).eq("id", userId);
    if (refused.length) console.warn("dream changes refused:", JSON.stringify({ run_id: runId, refused }));
    return { status: "done", run_id: runId, set, retired, refused };
  } catch (e) {
    console.error("runDream error:", e.message);
    if (runId) await finishRun(runId, { status: "failed" }).catch(() => {});
    return { status: "error", run_id: runId || undefined };
  }
}

/**
 * Backfill facts for users active in the last `days` days, from their
 * existing summaries (one backfill pass each). Never throws.
 * @returns {Promise<Array<{user_id: string, status: string}>>}
 */
export async function backfillFacts({ days = 30, limit = 100, callModel = callJsonModel } = {}) {
  const out = [];
  try {
    const since = new Date(Date.now() - days * 24 * 3600 * 1000).toISOString();
    const { data } = await supabaseAdmin
      .from("threads")
      .select("user_id")
      .gt("updated_at", since)
      .limit(5000);
    const users = [...new Set((data || []).map((r) => r.user_id))].slice(0, limit);
    for (const userId of users) {
      // Users who already have facts were picked up by the segment writer: skip them.
      const { count } = await supabaseAdmin
        .from("user_facts").select("id", { count: "exact", head: true }).eq("user_id", userId);
      if (count > 0) { out.push({ user_id: userId, status: "has_facts" }); continue; }
      const r = await runDream({ userId, mode: "backfill", callModel });
      out.push({ user_id: userId, status: r.status, set: r.set || 0 });
    }
  } catch (e) {
    console.error("backfillFacts error:", e.message);
  }
  return out;
}

// ─── Checking a change ──────────────────────────────────────────────

/**
 * Pure. Returns { op, key, value?, saidAt? } or { refused: reason }.
 * @param {object} c          - one proposed change
 * @param {Map} current       - fact_key -> current fact
 * @param {Map} sources       - label (S1, F2) -> { text, date }
 */
export function checkChange(c, current, sources) {
  if (!c || typeof c !== "object") return { refused: "shape" };
  const op = String(c.op || "").toLowerCase();
  if (op !== "set" && op !== "retire") return { refused: "op" };
  const key = normalizeFactKey(c.key);
  if (!key) return { refused: "key" };

  const existing = current.get(key);
  if (existing && (existing.pinned || existing.explicit)) return { refused: "locked" };

  const labels = (Array.isArray(c.sources) ? c.sources : [])
    .map((l) => String(l).trim().toUpperCase())
    .filter((l) => sources.has(l));
  if (labels.length === 0) return { refused: "no_source" };
  // Every change traces to a segment: directly, or through a fact the segments wrote.
  const cited = labels.map((l) => sources.get(l));

  if (op === "retire") {
    if (!existing) return { refused: "no_such_fact" };
    return { op, key };
  }

  // Relative time counts from when it was said: the newest cited source that
  // has some ("died this morning" in a segment dated Dec 6), else the newest cited.
  const dated = (list) => list.map((s) => s.date).filter(Boolean).sort().pop() || null;
  const refDate = dated(cited.filter((s) => hasRelativeTime(s.text))) || dated(cited);
  const checked = checkFact(key, c.value, { refDate });
  if (checked.refused) return { refused: checked.refused };
  if (existing && existing.value.trim().toLowerCase() === checked.value.trim().toLowerCase()) {
    // checkFact took advice or a guess out and what's left is the old value.
    return { refused: hadAdvice(c.value) ? "advice_only" : "unchanged" };
  }
  // A change whose only addition was StoneHead's advice, a next step or his
  // guess: what's left of it says nothing the old value didn't. (A change
  // with no advice in it that only drops clauses is a tightening, and goes.)
  if (existing && hadAdvice(c.value)) {
    const old = new Set(clauses(existing.value).map((x) => x.toLowerCase()));
    if (clauses(checked.value).every((x) => old.has(x.toLowerCase()))) return { refused: "advice_only" };
  }
  const citedText = cited.map((s) => s.text).join("\n");
  if (ungrounded(checked.value, citedText, cited.map((s) => s.date)).length) return { refused: "ungrounded" };
  // A pet's name is in its key: it has to come from what's cited too.
  if (checked.key.startsWith("pets.") &&
      !citedText.toLowerCase().includes(checked.key.slice(5).replace(/_/g, " "))) {
    return { refused: "ungrounded" };
  }
  const saidAt = dated(cited);
  return { op, key: checked.key, value: checked.value, saidAt, refDate };
}

// Reasons whose value must not be kept: it held excluded or crisis content, or a precise location.
const SENSITIVE_REFUSAL = /^(filter:|location$)/;

/** One entry for dream_runs.refused: what was proposed, unless the reason says it's sensitive. */
export function refusal(key, reason, value) {
  const out = { key, reason };
  const v = String(value ?? "").replace(/\s+/g, " ").trim();
  if (v && !SENSITIVE_REFUSAL.test(reason)) out.value = v.length > FACT_VALUE_MAX ? v.slice(0, FACT_VALUE_MAX) + "…" : v;
  return out;
}

function hadAdvice(value) {
  const v = String(value ?? "").replace(/\s+/g, " ").trim();
  return stripAdviceClauses(v) !== clauses(v).join("; ");
}

/**
 * The numbers and names in a value that don't appear in the cited text.
 * Names: capitalized words after the first word. Day and month names are
 * allowed (fixing time adds them), and so is "StoneHead".
 * A date is grounded when the cited text has relative time or a weekday to
 * work it out from ("this morning", "next month", "on Friday") and it falls
 * near the date of something cited: within 10 days ("Dec 6, 2026"), 13
 * months ("Jan 2027") or a year ("2025"). That is fixing time, not inventing.
 */
export function ungrounded(value, citedText, citedDates = []) {
  const hay = String(citedText || "").toLowerCase();
  const allowed = new Set([...DAY_NAMES, ...MONTHS, "StoneHead", "I"].map((w) => w.toLowerCase()));
  const missing = [];
  let v = String(value);
  const days = (citedDates || []).map(localDay).filter(Boolean);
  if (days.length && (hasRelativeTime(hay) || TIME_WORDS.test(hay))) {
    const near = (d, ms) => days.some((c) => Math.abs(d.getTime() - c.getTime()) <= ms);
    const DAY = 86400000;
    v = v
      .replace(DATE_DAY, (m, mon, dd, yyyy) => (near(new Date(Date.UTC(+yyyy, monthIndex(mon), +dd)), 10 * DAY) ? " " : m))
      .replace(DATE_MONTH, (m, mon, yyyy) => (near(new Date(Date.UTC(+yyyy, monthIndex(mon), 1)), 400 * DAY) ? " " : m))
      .replace(DATE_YEAR, (m, yyyy) => (days.some((c) => Math.abs(c.getUTCFullYear() - +yyyy) <= 1) ? " " : m));
  }
  for (const n of v.match(/\d+(?:[.,]\d+)?/g) || []) {
    if (!hay.includes(n.toLowerCase())) missing.push(n);
  }
  const words = v.split(/\s+/).slice(1);
  for (const w of words) {
    const name = w.replace(/^[^A-Za-z]+|[^A-Za-z']+$/g, "").replace(/'s$/, "");
    if (!/^[A-Z][a-zA-Z']+$/.test(name)) continue;
    if (allowed.has(name.toLowerCase())) continue;
    if (!hay.includes(name.toLowerCase())) missing.push(name);
  }
  return missing;
}

const MON_RE = "(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Sept|Oct|Nov|Dec)[a-z]*\\.?";
const DATE_DAY = new RegExp(`\\b${MON_RE} (\\d{1,2})(?:st|nd|rd|th)?,? (\\d{4})\\b`, "gi");
const DATE_MONTH = new RegExp(`\\b${MON_RE} (\\d{4})\\b`, "gi");
const DATE_YEAR = /\b((?:19|20)\d{2})\b/g;
const TIME_WORDS = /\b(sunday|monday|tuesday|wednesday|thursday|friday|saturday|weekend|week|month|year|ago|soon|tonight)\b/i;
function monthIndex(mon) {
  return ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"].indexOf(mon.slice(0, 3).toLowerCase());
}

// ─── Internal ───────────────────────────────────────────────────────

function dayLabel(d) {
  const date = new Date(d);
  return `${date.toISOString().slice(0, 10)} (${DAY_NAMES[date.getUTCDay()]})`;
}

function buildPrompt(today, facts, segments) {
  const sources = new Map();
  const factLines = facts.map((f, i) => {
    const label = `F${i + 1}`;
    sources.set(label, { text: `${f.fact_key}: ${f.value}`, date: f.said_at });
    const lock = f.pinned || f.explicit ? " [locked]" : "";
    return `${label}${lock} ${f.fact_key}: ${f.value} (as of ${dayLabel(f.said_at)})`;
  });
  const segLines = segments.map((s, i) => {
    const label = `S${i + 1}`;
    const date = s.segment_end || s.created_at;
    sources.set(label, { text: s.summary, date });
    return `${label} ${dayLabel(date)}: ${String(s.summary).slice(0, SUMMARY_MAX_CHARS)}`;
  });
  const prompt =
    `TODAY: ${dayLabel(today)}\n\n` +
    `FACTS\n${factLines.length ? factLines.join("\n") : "(none yet)"}\n\n` +
    `SEGMENTS\n${segLines.join("\n\n")}`;
  return { prompt, sources };
}

async function finishRun(runId, patch) {
  const { error } = await supabaseAdmin
    .from("dream_runs")
    .update({ ...patch, finished_at: new Date().toISOString() })
    .eq("id", runId);
  if (error) console.warn("dream run update failed:", error.message);
}
