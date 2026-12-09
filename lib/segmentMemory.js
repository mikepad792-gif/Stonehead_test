// lib/segmentMemory.js
// StoneHead — segment summaries (memory 2.5, Phase B)
//
// Replaces the once-at-message-8 writer, which lost everything said later in
// a thread (24 of 53 things asked about in the Dec 5 benchmark were in no
// summary at all). A thread is now summarized in segments:
//
//   A segment ends after 30 minutes of quiet, or at 40 unsummarized messages,
//   and needs at least 2 user turns (threads_to_summarize(), migration 026).
//   Two checkers find them:
//     - chat-postwork-background, after each message: the user's threads with
//       a 5-minute quiet window (switching threads closes the last one fast)
//     - api/memory-sweep.js every 15 minutes: everyone, 30-minute window; it
//       only lists threads and hands them to memory-segment-background
//
// The writer, in order (handoff v2, section 2):
//   1. open_segment(): the unsummarized messages, oldest first (40, and 10 more
//      to look ahead)
//   2. only a crisis span is left out (lib/safetySpan.js): from 3 user turns
//      before the first flagged turn through the turn the post-crisis window
//      releases on. It closes with no summary and no facts (closed_safety). The
//      stretch before it closes at once, summarized normally; the messages
//      after it start a new segment. Resources or a check-in StoneHead gave on
//      his own, with no flagged turn, wait on the person's next message: a
//      clear "i'm okay" drops only that exchange, anything else is a span.
//      Messages written before migration 030
//      have no safety labels and keep the old rule: a segment with a crisis
//      reply closes empty. Otherwise drop safety-adjacent turns
//      (dropSafetyAdjacent)
//   3. ONE model call: the summary, the facts, and which injected memories the
//      replies actually drew on
//   4. the exclusion filter (summary and each fact)
//   5. save_segment(): claims the segment and saves it in one transaction. A
//      second writer gets claimed=false and throws its work away, facts too.
//   6. facts through upsert_fact (lib/userFacts.js), only after the claim
//
// Two modes. "due": the sweep or postwork found the segment due (quiet, or 40
// messages; on an active thread the last 3 user turns stay open as a possible
// lead-up). "entry": right after a safety turn (chat-send) and after each turn
// in the thread postwork ran for: cut before a crisis span, close the span once
// it has released, and leave the rest open.
//
// Message ids go to SQL, never timestamps: a JS Date drops Postgres's
// microseconds, and a round trip could break the summarized_through pointer.

import { supabaseAdmin } from "./supabase.js";
import { FRAMES } from "./frameDetect.js";
import { stripModelTags } from "./sanitize.js";
import { AI_MODEL_SUMMARY } from "./config.js";
import { MEMORY_EXCLUSION_NOTE, memoryExclusionReasons, memoryLeakReasons, dropSafetyAdjacent, isSafetyReply } from "./memoryFilter.js";
import { isSafetyTurn } from "./sessionMemory.js";
import { FACT_RULES, absoluteTime, fmtDay, localDay, writeFacts } from "./userFacts.js";
import { callJsonModel } from "./memoryModel.js";
import { capIndex, isLabeled, labelFires, planPass } from "./safetySpan.js";

const WEEKDAY_NAMES = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];

export const SEGMENT_MAX_MESSAGES = 40;
const LOOKAHEAD = 10;                // read past the 40, so a crisis right after them still takes its lead-up
const MAX_PASSES = 6;                // stretches one call closes, at most two per pass
const QUIET_MS = 5 * 60 * 1000;      // a thread this quiet is not mid-conversation (postwork's window)
const CLOSED = new Set(["saved", "closed_safety", "closed_short", "closed_filtered", "closed_failed", "closed_empty"]);
const MIN_USER_TURNS = 2;
const SUMMARY_MAX_CHARS = 2400;      // ~250 words plus slack; the prompt asks for 150 to 250
const SEGMENT_MAX_TOKENS = 1800;     // summary + facts + used ids, with room to spare
const MESSAGE_MAX_CHARS = 1500;      // per message, in the transcript sent to the model
const GIVE_UP_AFTER_MS = 24 * 3600 * 1000; // a segment the model keeps failing on closes empty after a day
const POSTWORK_QUIET = "5 minutes";
const POSTWORK_LIMIT = 3;            // segments one postwork run will write

const VALID_FRAMES = new Set(FRAMES);

const SYSTEM_PROMPT =
  "You write StoneHead's memory of a chat with one person. StoneHead is a laid-back cannabis " +
  "companion; the person is 'they'. You get one stretch of the chat (a segment). Reply with ONLY " +
  "a JSON object, no markdown, no preamble:\n" +
  '{"summary": "...", "frame_tag": "...", "facts": [{"key": "...", "value": "..."}], "used": ["M1"]}\n\n' +
  "summary: 150 to 250 words of plain prose about this segment, written as something to remember " +
  "about them. KEEP THE SPECIFICS: names (pets, strains, gear, places they mention), numbers " +
  "(sizes, temps, doses, dates, prices), plans and what they decided, questions left open, and how " +
  "it felt for them. Cover the WHOLE segment, including what came up near the end. Don't pad.\n" +
  "It can start or stop in the middle of things: write what is there, and never remark on how it " +
  "starts or ends, or say that anything is missing.\n" +
  "The summary is what THEY said and did. StoneHead's suggestions, questions and lines stay out, " +
  "unless they agreed to one or acted on it (then say they decided it: \"they're going to raise " +
  "the light\"). Never put his words in their mouth: if StoneHead said \"try to get him seen\" " +
  "and they didn't say they were trying, they weren't.\n" +
  "Never relative time (\"this morning\", \"yesterday\", \"next month\"): write the date, worked " +
  "out from SEGMENT ENDED (\"on Dec 6, 2026\", \"around Jan 2027\").\n\n" +
  "frame_tag: one of breakthrough, challenge, friction, trust-building, routine, grounding.\n\n" +
  "facts: durable facts about them from this segment only, things worth knowing next week. " +
  "Use a key already in KNOWN FACTS when this segment gives it a new value. Leave out anything " +
  "only true for a moment. An empty list is fine.\n" + FACT_RULES + "\n\n" +
  "used: the labels (M1, M2, ...) of the notes under NOTES SHOWN DURING THIS SEGMENT that " +
  "StoneHead's replies actually drew on: he referred to or relied on what the note says. Not ones " +
  "that were merely shown. An empty list if none.\n\n" +
  MEMORY_EXCLUSION_NOTE + " The same rule applies to every fact.\n\n" +
  "If the segment is excluded (mostly about those topics, or about someone being in crisis or " +
  "wanting to hurt themselves), reply exactly " +
  '{"summary": "", "frame_tag": "routine", "facts": [], "used": []}. ' +
  "The summary must be an EMPTY STRING, with no explanation: never write that something is " +
  "excluded, not retained, or left out, and never mention these rules.";

/**
 * Close what is due in one thread's unsummarized messages. Never throws.
 *
 * @param {object} args
 * @param {string} args.threadId
 * @param {string} [args.userId]  - when given, the thread must belong to them
 * @param {"due"|"entry"} [args.mode]
 *   due (the sweep, postwork's check): the segment went quiet or hit 40 messages.
 *   entry (chat-send after a safety turn; postwork for the thread it ran for):
 *   only cut before a crisis span, and close the span once it has released.
 * @returns {Promise<{status: string, memory_id?: string, facts?: number, pieces: Array}>}
 *   status: the last stretch's, or empty | open | error.
 *   Each stretch: empty | closed_safety | closed_short | closed_filtered | closed_failed |
 *   closed_empty | saved | not_claimed | failed | error. pieces lists every stretch closed, in
 *   order, each {status, messages, memory_id?, facts?}.
 */
export async function writeSegment({ threadId, userId = null, mode = "due" }) {
  const pieces = [];
  const done = (status = null) => {
    const last = pieces[pieces.length - 1];
    return { ...(last || {}), status: status || (last ? last.status : "open"), pieces };
  };
  try {
    let q = supabaseAdmin.from("threads").select("id, user_id, tab").eq("id", threadId);
    if (userId) q = q.eq("user_id", userId);
    const { data: thread } = await q.single();
    if (!thread) return done("error");

    for (let pass = 0; pass < MAX_PASSES; pass++) {
      const { data: rows, error: segErr } = await supabaseAdmin.rpc("open_segment", {
        p_thread: threadId,
        p_max: SEGMENT_MAX_MESSAGES + LOOKAHEAD,
      });
      if (segErr) {
        console.warn("open_segment error:", segErr.message);
        return done("error");
      }
      const window = Array.isArray(rows) ? rows : [];
      if (window.length === 0) return done(pass === 0 ? "empty" : null);

      // Written before migration 030 (or by a path that doesn't label, like the
      // under-13 reply): the old rule, on the first 40 messages, only when due.
      if (!window.every(isLabeled)) {
        if (mode === "entry") return done();
        pieces.push(await writeWhole(thread, window.slice(0, capIndex(window, SEGMENT_MAX_MESSAGES) + 1)));
        return done();
      }

      const full = window.length >= SEGMENT_MAX_MESSAGES + LOOKAHEAD;
      const lastAt = Date.parse(window[window.length - 1].created_at);
      const quiet = !full && Date.now() - lastAt >= QUIET_MS;
      const plan = planPass(window, {
        mode, quiet, full,
        maxMessages: SEGMENT_MAX_MESSAGES,
        minUserTurns: MIN_USER_TURNS,
        isSafetyTurn,
      });
      for (const a of plan.actions) {
        const r = a.kind === "span"
          ? await closeSpan(thread, window.slice(a.start, a.end + 1))
          : await writePiece(thread, window, a, plan.drops);
        pieces.push(r);
        // Failed, not claimed, error: stop. Stretches close in order.
        if (!CLOSED.has(r.status)) return done();
      }
      if (!plan.more) return done();
    }
    return done();
  } catch (e) {
    console.error("writeSegment error:", e.message);
    return done("error");
  }
}

/**
 * After each message (chat-postwork-background): close the user's segments
 * that have gone 5 minutes quiet, or hit 40 messages. The thread just written
 * to is never quiet, so it only closes here at 40. Never throws.
 */
export async function closeDueSegments({ userId, quiet = POSTWORK_QUIET, limit = POSTWORK_LIMIT }) {
  const results = [];
  try {
    const { data, error } = await supabaseAdmin.rpc("threads_to_summarize", {
      p_user: userId,
      p_quiet: quiet,
      p_limit: limit,
    });
    if (error) {
      console.warn("threads_to_summarize error:", error.message);
      return results;
    }
    for (const row of data || []) {
      results.push(await writeSegment({ threadId: row.thread_id, userId }));
    }
  } catch (e) {
    console.warn("closeDueSegments error:", e.message);
  }
  return results;
}

// ─── Internal ───────────────────────────────────────────────────────

/**
 * The old rule, for messages without safety labels: a segment where StoneHead gave a crisis
 * reply (988, "are you thinking about ending your life") is never summarized at all. The
 * person's own lines can be pure hinting that no detector catches (thread 19c23951, Dec 5:
 * "the first part's already answered ... odds are in my favor"), so the ±1 window would let
 * the lead-up through. Fails closed. Any labels a mixed window does carry count too.
 */
async function writeWhole(thread, segment) {
  if (segment.some((m) => m.role === "assistant" && (isSafetyReply(m.content) || labelFires(m)))) {
    return closeSpan(thread, segment);
  }
  // Safety turns and their neighbours never reach the summarizer (Addendum C5).
  const scrubbed = dropSafetyAdjacent(segment, (text, i, t) => labelFires(t[i]) || isSafetyTurn(text, i, t));
  return summarizeSegment(thread, segment, scrubbed);
}

/**
 * A stretch with no crisis span in it, summarized normally, minus any exchange the plan dropped
 * (resources or a check-in StoneHead gave on his own, answered with a clear okay;
 * lib/safetySpan.js). dropSafetyAdjacent still runs, belt and braces: the plan already put
 * every flagged turn in a span, so it finds nothing unless the two disagree.
 */
async function writePiece(thread, window, { start, end }, drops) {
  const segment = window.slice(start, end + 1);
  const kept = segment.filter((_, i) => !drops.has(start + i));
  return summarizeSegment(thread, segment, dropSafetyAdjacent(kept, isSafetyTurn));
}

/** A crisis span: closed with no summary and no facts. */
async function closeSpan(thread, segment) {
  const r = await saveSegment({ thread, first: segment[0], last: segment[segment.length - 1], count: segment.length, summary: null });
  return { ...r, status: r.status === "saved" ? "closed_safety" : r.status, messages: segment.length };
}

/**
 * One model call for a segment, then the filters, the claim and the facts. segment is what the
 * claim covers; scrubbed is what the model reads.
 */
async function summarizeSegment(thread, segment, scrubbed) {
  const first = segment[0];
  const last = segment[segment.length - 1];
  const messages = segment.length;
  const close = async (summary, extra = {}) => ({
    ...(await saveSegment({ thread, first, last, count: segment.length, summary, ...extra })),
    messages,
  });

  const userTurns = scrubbed.filter((m) => m.role === "user").length;
  if (userTurns < MIN_USER_TURNS) {
    // Close it empty, or the sweep retries it every 15 minutes forever.
    const r = await close(null);
    return { ...r, status: r.status === "saved" ? "closed_short" : r.status };
  }

  const [shown, known] = await Promise.all([
    injectedDuring(thread, segment),
    currentFactKeys(thread.user_id),
  ]);

  const parsed = await callJsonModel({
    model: AI_MODEL_SUMMARY,
    system: SYSTEM_PROMPT,
    user: buildPrompt(scrubbed, shown, known, last.created_at),
    label: "segment summary",
    maxTokens: SEGMENT_MAX_TOKENS,
  });
  if (!parsed) {
    // Leave it open for the next sweep, unless it has been failing for a day.
    if (Date.now() - new Date(last.created_at).getTime() > GIVE_UP_AFTER_MS) {
      const r = await close(null);
      return { ...r, status: r.status === "saved" ? "closed_failed" : r.status };
    }
    return { status: "failed", messages };
  }

  let summary = stripModelTags(String(parsed.summary || "")).replace(/[ \t]+/g, " ").trim();
  // Dates, not "this morning": a later thread reads this summary too.
  summary = absoluteTime(summary, last.created_at);
  if (summary.length > SUMMARY_MAX_CHARS) summary = summary.slice(0, SUMMARY_MAX_CHARS).replace(/\s+\S*$/, "") + "…";
  let filtered = false;
  let leaked = false;
  if (!summary) {
    console.warn("segment summary empty: the model declined (exclusion note) or wrote nothing");
  } else {
    // The exclusion filter, plus what the model must never send back:
    // talk about the rules ("per the rules no summary is retained") or
    // crisis content (the Nov 30 thread). Either way the segment closes
    // empty, and its facts are dropped with it.
    const leak = memoryLeakReasons(summary);
    const reasons = [...memoryExclusionReasons(summary), ...leak];
    if (leak.length > 0) leaked = true;
    if (reasons.length > 0) {
      // Fails closed: dropped, not redacted. The segment still closes.
      console.warn("session memory rejected by exclusion filter:", JSON.stringify({ reasons, thread_id: thread.id }));
      summary = "";
      filtered = true;
    }
  }

  const frame = String(parsed.frame_tag || "routine").toLowerCase().trim();
  const used = (Array.isArray(parsed.used) ? parsed.used : [])
    .map((l) => shown.byLabel.get(String(l).trim().toUpperCase()))
    .filter(Boolean);

  const r = await close(summary || null, {
    frame: VALID_FRAMES.has(frame) ? frame : "routine",
    used,
  });
  if (r.status !== "saved") return r; // not claimed: another writer has it; discard the facts too

  // A summary that leaked rules talk or crisis content, or that the model
  // left empty because the segment was excluded, takes its facts down with
  // it: they came from the same reading of the same segment. A summary the
  // ordinary exclusion filter blocked (an age, say) keeps its clean facts;
  // each fact passes the same filters on its own in checkFact.
  const facts = leaked || (!summary && !filtered) ? [] : Array.isArray(parsed.facts) ? parsed.facts.slice(0, 20) : [];
  const { written } = await writeFacts({
    userId: thread.user_id,
    facts,
    threadId: thread.id,
    source: "chat",
    saidAt: last.created_at,
  });
  return {
    ...r,
    status: summary ? "saved" : filtered ? "closed_filtered" : "closed_empty",
    facts: written.length,
  };
}

async function saveSegment({ thread, first, last, count, summary, frame = "routine", used = [] }) {
  const { data, error } = await supabaseAdmin.rpc("save_segment", {
    p_thread: thread.id,
    p_first_msg: first.id,
    p_last_msg: last.id,
    p_summary: summary,
    p_frame_tag: frame,
    p_tab: thread.tab,
    p_message_count: count,
    p_used: used,
  });
  if (error) {
    console.warn("save_segment error:", error.message);
    return { status: "error" };
  }
  if (!data || data.claimed !== true) {
    console.warn("segment not claimed: another writer saved it first");
    return { status: "not_claimed" };
  }
  return { status: "saved", memory_id: data.memory_id || null };
}

/**
 * The summaries and facts chat-send injected into this segment's turns (from
 * memory_retrievals), labelled M1, M2, ... for the model. byLabel maps a label
 * back to the memory id for save_segment's p_used.
 */
async function injectedDuring(thread, segment) {
  const out = { lines: [], byLabel: new Map() };
  try {
    const turnIds = segment.filter((m) => m.role === "user").map((m) => m.id);
    if (turnIds.length === 0) return out;
    const { data: rows } = await supabaseAdmin
      .from("memory_retrievals")
      .select("summary_id, fact_id")
      .eq("thread_id", thread.id)
      .is("used", null)
      .in("turn_msg_id", turnIds);
    const summaryIds = [...new Set((rows || []).map((r) => r.summary_id).filter(Boolean))];
    const factIds = [...new Set((rows || []).map((r) => r.fact_id).filter(Boolean))];
    const [{ data: sums }, { data: facts }] = await Promise.all([
      summaryIds.length
        ? supabaseAdmin.from("session_memories").select("id, summary").in("id", summaryIds)
        : Promise.resolve({ data: [] }),
      factIds.length
        ? supabaseAdmin.from("user_facts").select("id, fact_key, value").in("id", factIds)
        : Promise.resolve({ data: [] }),
    ]);
    let n = 0;
    for (const s of sums || []) {
      const label = `M${++n}`;
      out.byLabel.set(label, s.id);
      out.lines.push(`${label} (past chat): ${String(s.summary).slice(0, 600)}`);
    }
    for (const f of facts || []) {
      const label = `M${++n}`;
      out.byLabel.set(label, f.id);
      out.lines.push(`${label} (fact ${f.fact_key}): ${f.value}`);
    }
  } catch (e) {
    console.warn("injectedDuring error:", e.message);
  }
  return out;
}

async function currentFactKeys(userId) {
  try {
    const { data } = await supabaseAdmin
      .from("user_facts")
      .select("fact_key, value")
      .eq("user_id", userId)
      .is("superseded_at", null)
      .limit(60);
    return data || [];
  } catch {
    return [];
  }
}

function buildPrompt(messages, shown, known, endedAt) {
  const transcript = messages
    .map((m) => `${m.role === "user" ? "them" : "StoneHead"}: ${String(m.content || "").slice(0, MESSAGE_MAX_CHARS)}`)
    .join("\n");
  const knownLines = known.length
    ? known.map((f) => `- ${f.fact_key}: ${f.value}`).join("\n")
    : "(none yet)";
  const shownLines = shown.lines.length ? shown.lines.join("\n") : "(none)";
  const day = localDay(endedAt);
  const ended = day ? `SEGMENT ENDED: ${WEEKDAY_NAMES[day.getUTCDay()]}, ${fmtDay(day)}\n\n` : "";
  return `${ended}KNOWN FACTS\n${knownLines}\n\nNOTES SHOWN DURING THIS SEGMENT\n${shownLines}\n\nSEGMENT\n${transcript}`;
}
