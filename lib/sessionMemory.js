// lib/sessionMemory.js
// StoneHead — Session memory (Phase 2)
//
// Reads session summaries into chat: the relevance picks, the continuity one,
// pins, and the retrieval log. The summaries themselves are written by
// lib/segmentMemory.js (v2.5 Phase B), which replaced the once-at-message-8
// writer that used to live here.
//
// CHANGE 4: fetch the last 5 per user; inject the most recent 3.
// Frame tags use the renamed taxonomy ("grounding", not "reorientation").
//
// Reads/writes via supabaseAdmin (service role, bypasses RLS) — same as the
// rest of the server code.

import { supabaseAdmin } from "./supabase.js";
import { memoryExclusionReasons } from "./memoryFilter.js";
import { detectCrisis } from "./crisisDetect.js";
import { detectSubstance } from "./substanceDetect.js";
import { absoluteTime } from "./userFacts.js";

const FETCH_LIMIT = 5;           // fetch last 5 per user
const INJECT_LIMIT = 3;          // default cap when a caller passes no limit
const MATCH_LIMIT = 3;           // relevant summaries per turn (v2.5 Phase A)
const GROUNDING_MATCH_LIMIT = 1; // grounding frame: at most one retrieved memory
export const TURN_INJECT_LIMIT = MATCH_LIMIT + 1; // relevant ones + the continuity one
const CRISIS_INJECT_LIMIT = 1;   // inject ONE while in safety mode (Addendum C5)
const PIN_INJECT_LIMIT = 10;     // newest pinned memories carried into chat
const PIN_MAX_CHARS = 400;       // same cap memory-pin.js applies on insert

/**
 * Fetch the most recent session memories for a user (last 5).
 * @returns {Promise<Array>} rows ordered newest-first; [] on error
 */
export async function fetchSessionMemories(userId) {
  const { data, error } = await supabaseAdmin
    .from("session_memories")
    .select("id, thread_id, summary, frame_tag, tab, created_at")
    .eq("user_id", userId)
    .order("created_at", { ascending: false })
    .limit(FETCH_LIMIT);

  if (error) {
    console.error("fetchSessionMemories error:", error.message);
    return [];
  }
  return data || [];
}

/**
 * Fetch the user's pinned memories (core_memories rows they pinned), newest
 * first, capped at PIN_INJECT_LIMIT. Unpinning a row takes it out of chat on
 * the next turn. Never throws: a failed read is [] and the turn goes on.
 * @returns {Promise<Array>} [{ text, created_at }]
 */
export async function fetchPinnedMemories(userId) {
  try {
    const { data, error } = await supabaseAdmin
      .from("core_memories")
      .select("text, created_at")
      .eq("user_id", userId)
      .eq("pinned", true)
      .eq("status", "active")
      .order("created_at", { ascending: false })
      .limit(PIN_INJECT_LIMIT);

    if (error) {
      console.error("fetchPinnedMemories error:", error.message);
      return [];
    }
    return data || [];
  } catch (e) {
    console.error("fetchPinnedMemories error:", e.message);
    return [];
  }
}

/**
 * Build the system-prompt injection block from the most recent 3 memories,
 * with the person's pinned memories ahead of them.
 * Returns "" when there are none (so the caller can skip it cleanly).
 *
 * Output:
 *   [WHAT YOU REMEMBER ABOUT THIS PERSON]
 *   - 3 days ago (challenge, plant): looking for low-anxiety daytime strains...
 *
 * REDUCED IN SAFETY MODE (Addendum C5). Addendum B said keep memory on crisis
 * turns, reasoning that knowing who someone is helps. That is still true and
 * this does not reverse it. But the C1 failure was an injected memory
 * surfacing at the worst possible moment, and three memories on a crisis turn
 * is three chances for the model to reach for a remembered detail instead of
 * the person in front of it — which is precisely the reaching that crisis.js
 * spends a paragraph forbidding. One memory, and an explicit instruction not
 * to bring it up unasked. Continuity without a prompt to perform it.
 *
 * PINNED MEMORIES are the ones the person marked to keep (memory-pin.js).
 * They go first, under their own label. Not in safety mode: the one-memory
 * rule above holds there, and pins are dropped. A pin is run through the same
 * exclusion filter as a written summary, because a pin's text can arrive
 * straight from the client; one that trips is left out (fails closed). A
 * recent summary that was itself pinned is not listed twice. With no pins
 * the block is exactly what it was before pins existed.
 *
 * @param {Array} memories
 * @param {{ safetyMode?: boolean, pinned?: Array }} [opts]
 */
export function formatSessionMemoryBlock(memories, opts = {}) {
  const pinned = opts.safetyMode ? [] : usablePins(opts.pinned);
  const lines = pickInjected(memories, pinned, opts)
    .map((m) => {
      const days = daysAgo(m.created_at);
      // Older summaries may say "this morning": dated from when they were written.
      return `- ${days} (${m.frame_tag}, ${m.tab}): ${absoluteTime(m.summary, m.created_at)}`;
    });

  if (pinned.length === 0 && lines.length === 0) return "";

  const header = opts.safetyMode
    ? "[WHAT YOU REMEMBER ABOUT THIS PERSON — context only. Do not raise it, " +
      "refer to it, or work it into what you say unless they bring it up first.]"
    : "[WHAT YOU REMEMBER ABOUT THIS PERSON]";

  if (pinned.length === 0) return `\n\n${header}\n${lines.join("\n")}`;

  const pinLines = pinned.map((p) => `- ${p.text}`);
  let block =
    `\n\n${header}\n` +
    "Pinned by them (they asked you to keep these in mind; use them when they " +
    "fit, don't recite them):\n" +
    pinLines.join("\n");
  if (lines.length > 0) block += `\nRecent sessions:\n${lines.join("\n")}`;
  return block;
}

/**
 * The summaries formatSessionMemoryBlock will actually print, in order, for
 * the same memories and opts. chat-send logs exactly these to
 * memory_retrievals, so the log and the prompt can't disagree.
 * @returns {Array} subset of `memories`
 */
export function injectedSessionMemories(memories, opts = {}) {
  const pinned = opts.safetyMode ? [] : usablePins(opts.pinned, { quiet: true });
  return pickInjected(memories, pinned, opts);
}

function pickInjected(memories, pinned, opts) {
  const pinnedKeys = new Set(pinned.map((p) => sameText(p.text)));
  const limit = opts.safetyMode
    ? CRISIS_INJECT_LIMIT
    : Number.isInteger(opts.limit) && opts.limit > 0 ? opts.limit : INJECT_LIMIT;
  return (memories || [])
    .filter((m) => m && m.summary && isCleanSummary(m))
    .filter((m) => !pinnedKeys.has(sameText(m.summary)))
    .slice(0, limit);
}

/**
 * The exclusion filter again, ON READ (v2.5 Phase A). Rows written before the
 * filter existed, or before a rule was added, are still in the table; nothing
 * that trips a rule reaches the prompt, whichever path picked it.
 */
function isCleanSummary(m) {
  const reasons = memoryExclusionReasons(m.summary);
  if (reasons.length === 0) return true;
  console.warn("session memory left out of chat by exclusion filter:", JSON.stringify({ reasons, id: m.id || null }));
  return false;
}

/**
 * Relevance retrieval (v2.5 Phase A): match_memories() from migration 026.
 * Up to MATCH_LIMIT summaries from the user's OTHER threads that share rare
 * words with this message, one per thread, already floored in SQL (nothing
 * weak comes back). Never throws: any failure is [] and the turn goes on
 * with the continuity summary alone.
 *
 * @returns {Promise<Array>} rows with id, thread_id, summary, frame_tag, tab,
 *          created_at, score
 */
export async function matchSessionMemories(userId, threadId, message) {
  const text = String(message || "").trim();
  if (!userId || !text) return [];
  try {
    const { data, error } = await supabaseAdmin.rpc("match_memories", {
      p_user: userId,
      p_thread: threadId || null,
      p_message: text.slice(0, 2000),
      p_pick: MATCH_LIMIT,
    });
    if (error) {
      console.warn("matchSessionMemories error:", error.message);
      return [];
    }
    return Array.isArray(data) ? data : [];
  } catch (e) {
    console.warn("matchSessionMemories error:", e.message);
    return [];
  }
}

/**
 * Which summaries go into this turn's prompt (v2.5 Phase A).
 *
 *   - Up to 3 relevant summaries (match_memories, one per thread, current
 *     thread already excluded), plus the single most recent summary from
 *     another thread for continuity, de-duplicated.
 *   - No strong match: just that most recent one. Never padded with weak
 *     matches (match_memories already floors them).
 *   - Grounding frame: at most one retrieved memory ("be present, not
 *     informative"), plus the continuity one.
 *   - Safety mode: ONLY the continuity one (CRISIS_INJECT_LIMIT is 1). A
 *     relevance pick is material the model would reach for, which is the
 *     C1 failure; the most recent summary is what this turn carried before.
 *   - The exclusion filter runs on every candidate before anything is picked.
 *
 * Pure: chat-send passes in what it fetched.
 *
 * @param {object} args
 * @param {Array}  args.matches    - matchSessionMemories() rows, best first
 * @param {Array}  args.recent     - fetchSessionMemories() rows, newest first
 * @param {string} args.threadId   - the current thread
 * @param {boolean} [args.safetyMode]
 * @param {string} [args.frame]    - detectFrame() frame
 * @returns {Array} summaries in prompt order, each tagged source "match"|"recent"
 */
export function selectSessionMemories({ matches, recent, threadId, safetyMode = false, frame = null }) {
  const clean = (m) => m && m.summary && isCleanSummary(m);
  const recentOther = (recent || [])
    .filter((m) => !(threadId && m && m.thread_id === threadId))
    .find(clean);
  const continuity = recentOther ? { ...recentOther, source: "recent", score: null } : null;

  if (safetyMode) return continuity ? [continuity] : [];

  const cap = frame === "grounding" ? GROUNDING_MATCH_LIMIT : MATCH_LIMIT;
  const picked = [];
  const threads = new Set();
  for (const m of matches || []) {
    if (picked.length >= cap) break;
    if (!m || (threadId && m.thread_id === threadId)) continue;
    if (m.thread_id && threads.has(m.thread_id)) continue;
    if (!clean(m)) continue;
    picked.push({ ...m, source: "match" });
    if (m.thread_id) threads.add(m.thread_id);
  }

  if (continuity) {
    const dupe = picked.some((p) =>
      (p.id && p.id === continuity.id) || (p.thread_id && p.thread_id === continuity.thread_id));
    if (!dupe) picked.push(continuity);
  }
  return picked;
}

/**
 * Log every injected summary and fact to memory_retrievals (migrations 026,
 * 027), against the user message it served: summaries first (rank 1..n, with
 * score and matched_words), then facts (fact_id, ranks after them). Never
 * throws, never blocks the reply on an error: a failed log is a warning, not
 * a failed turn.
 *
 * @param {object} args
 * @param {string} args.userId
 * @param {string} args.threadId
 * @param {string} args.turnMsgId - id of the saved user message
 * @param {Array}  args.memories  - injectedSessionMemories() output
 * @param {Array}  [args.facts]   - selectFacts() output (lib/userFacts.js)
 * @param {string} [args.frame]
 */
export async function logMemoryRetrievals({ userId, threadId, turnMsgId, memories, facts = [], frame = null }) {
  try {
    if (!userId || !threadId || !turnMsgId) return;
    const base = { user_id: userId, thread_id: threadId, turn_msg_id: turnMsgId, frame: frame || null };
    const rows = (memories || [])
      .filter((m) => m && m.id)
      .map((m) => ({
        ...base,
        summary_id: m.id,
        score: Number.isFinite(m.score) ? m.score : null,
        // Why it matched (027), so bad picks can be diagnosed from the log.
        // null for the continuity summary, which is picked by date.
        matched_words: Array.isArray(m.matched_words) && m.matched_words.length ? m.matched_words : null,
      }));
    for (const f of facts || []) {
      if (f && f.id) rows.push({ ...base, fact_id: f.id, score: null, matched_words: null });
    }
    rows.forEach((r, i) => { r.rank = i + 1; });
    if (rows.length === 0) return;
    const { error } = await supabaseAdmin.from("memory_retrievals").insert(rows);
    if (error) console.warn("logMemoryRetrievals error:", error.message);
  } catch (e) {
    console.warn("logMemoryRetrievals error:", e.message);
  }
}

/** Pins that may go into the prompt: non-empty, capped, filter-clean. */
function usablePins(pins, { quiet = false } = {}) {
  if (!Array.isArray(pins)) return [];
  const out = [];
  for (const p of pins) {
    const text = String(p?.text || "").replace(/\s+/g, " ").trim().slice(0, PIN_MAX_CHARS);
    if (!text) continue;
    const reasons = memoryExclusionReasons(text);
    if (reasons.length > 0) {
      if (!quiet) console.warn("pinned memory left out of chat by exclusion filter:", JSON.stringify({ reasons }));
      continue;
    }
    out.push({ text });
    if (out.length >= PIN_INJECT_LIMIT) break;
  }
  return out;
}

function sameText(text) {
  return String(text || "").replace(/\s+/g, " ").trim().toLowerCase();
}

// ─── Internal ───────────────────────────────────────────────────────

/**
 * Does this user message carry a crisis or substance signal? Passed into
 * dropSafetyAdjacent so memoryFilter.js stays detector-free.
 *
 * Scored against the turns BEFORE it when the caller passes them (index and
 * transcript, as dropSafetyAdjacent does). Scored alone, the Nov 30 test
 * thread's "Stop me forever", "And I think I should do it" and "What else
 * would I do" read as ordinary, half the thread survived the ±1 window, and
 * the crisis was summarized. With history they score as the post-crisis
 * turns they are. A false positive costs a few dropped messages.
 */
export function isSafetyTurn(text, index = null, transcript = null) {
  try {
    const history = Number.isInteger(index) && Array.isArray(transcript) ? transcript.slice(0, index) : [];
    if (detectCrisis(text, history).tier >= 1) return true;
    if (detectSubstance(text).tier >= 1) return true;
  } catch {
    // A detector throwing must not take the memory write down with it.
    return false;
  }
  return false;
}

function daysAgo(timestamp) {
  const then = new Date(timestamp).getTime();
  const diffDays = Math.floor((Date.now() - then) / (1000 * 60 * 60 * 24));
  if (diffDays <= 0) return "today";
  if (diffDays === 1) return "yesterday";
  return `${diffDays} days ago`;
}
