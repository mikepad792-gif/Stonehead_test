// lib/consolidateMemory.js
// StoneHead — Memory consolidation / reflection (Phase 2.5, Section 3)
//
// Re-derives a small set of "core memories" from the session_memories log.
// Fire-and-forget, same slot as the other background writes. HIGHEST-RISK
// component — ships DARK: it writes core_memories rows, but the /memory page's
// Core section is flag-gated off until the output is validated post-launch.
//
// The two Senna guards (against closed-loop drift) are non-negotiable:
//   1. TRIGGER on fresh material only — runs when >= NEW_MEMORY_THRESHOLD new
//      session_memories arrived since last_consolidated_at. No cron: the job
//      fires only because new ground truth showed up, never over a frozen base.
//   2. ANCHORING — each cycle re-derives from the session_memories log (ground
//      truth), never from its own prior core-memory prose alone. Every pass
//      re-touches reality, so telephone-game drift can't form.
//
// Scope guard ("keep it dumb"): select / merge / mark superseded + one line of
// "why this carries." No salience scores, no decay, no propagation.

import { supabaseAdmin } from "./supabase.js";
import { stripModelTags } from "./sanitize.js";
import { openrouterChat } from "./openrouter.js";
import { AI_MODEL_CONSOLIDATION } from "./config.js";
import { MEMORY_EXCLUSION_NOTE, memoryExclusionReasons } from "./memoryFilter.js";

const NEW_MEMORY_THRESHOLD = 15;       // fresh session_memories required to fire
const SESSION_LOG_LIMIT = 40;          // ground-truth window passed to reflection
const MAX_CORE = 7;                    // cap the active set (model must choose, not accrete)
// Token budget for the reflection completion. Was 500: up to 7 items of
// text + why_it_carries in a JSON array, which Haiku 5.5's longer writing can
// overrun, cutting the array off before its closing bracket (same failure as
// the session summary at 120). 1200 leaves headroom; fields are still capped
// at 400/300 characters below.
const CONSOLIDATION_MAX_TOKENS = 1200;
const CONSOLIDATION_TEMPERATURE = 0.4; // moderate temp for reflective prose

/**
 * Run a consolidation pass for a user if enough fresh material has arrived.
 * Fire-and-forget; never throws into the caller.
 *
 * @param {object} args
 * @param {string} args.userId
 */
export async function maybeConsolidate({ userId }) {
  try {
    if (!userId) return;
    // Kill switch (env). Default ON so it runs dark in prod, per spec.
    if (process.env.CONSOLIDATION === "off") return;

    // ── Trigger: fresh material only ──────────────────────────────────
    const { data: userRow } = await supabaseAdmin
      .from("users")
      .select("last_consolidated_at")
      .eq("id", userId)
      .single();

    const since = userRow?.last_consolidated_at || null;

    let countQuery = supabaseAdmin
      .from("session_memories")
      .select("id", { count: "exact", head: true })
      .eq("user_id", userId);
    if (since) countQuery = countQuery.gt("created_at", since);

    const { count: newCount } = await countQuery;
    if (!newCount || newCount < NEW_MEMORY_THRESHOLD) return;

    // ── Ground truth: the session_memories log ────────────────────────
    const { data: sessions } = await supabaseAdmin
      .from("session_memories")
      .select("id, summary, frame_tag, created_at")
      .eq("user_id", userId)
      .order("created_at", { ascending: false })
      .limit(SESSION_LOG_LIMIT);

    if (!sessions || sessions.length === 0) return;

    // ── Continuity context: current active core (split pinned) ────────
    const { data: activeCore } = await supabaseAdmin
      .from("core_memories")
      .select("id, text, pinned")
      .eq("user_id", userId)
      .eq("status", "active");

    const pinned = (activeCore || []).filter((c) => c.pinned);
    const unpinned = (activeCore || []).filter((c) => !c.pinned);

    // ── Reflect ───────────────────────────────────────────────────────
    const derived = await reflect({ sessions, pinned, unpinned });
    // null = transient failure → leave the marker so it retries next time.
    if (derived === null) return;
    if (derived.length === 0) {
      // Model legitimately surfaced nothing — advance the marker so we don't
      // re-run against the same frozen base every message.
      await supabaseAdmin
        .from("users")
        .update({ last_consolidated_at: new Date().toISOString() })
        .eq("id", userId);
      return;
    }

    const sessionIds = sessions.map((s) => s.id);
    const capped = derived.slice(0, MAX_CORE);

    // ── Supersede the old unpinned active set (pinned rows are immune) ─
    if (unpinned.length > 0) {
      await supabaseAdmin
        .from("core_memories")
        .update({ status: "superseded" })
        .in("id", unpinned.map((c) => c.id));
    }

    // ── Insert the re-derived set ─────────────────────────────────────
    const rows = capped.map((d) => ({
      user_id: userId,
      text: d.text,
      why_it_carries: d.why_it_carries || null,
      status: "active",
      pinned: false,
      source: "reflection",
      source_session_ids: sessionIds, // traceable to ground truth, can't be invented
    }));
    await supabaseAdmin.from("core_memories").insert(rows);

    // ── Advance the trigger marker ────────────────────────────────────
    await supabaseAdmin
      .from("users")
      .update({ last_consolidated_at: new Date().toISOString() })
      .eq("id", userId);
  } catch (e) {
    console.error("maybeConsolidate error:", e.message);
  }
}

// ─── Internal ───────────────────────────────────────────────────────

/**
 * One OpenRouter call. Returns [{ text, why_it_carries }] or null.
 * Anchors on the session log; uses current core only for continuity.
 */
async function reflect({ sessions, pinned, unpinned }) {
  // Filter the ground truth on READ as well as on write. Rows written before
  // the exclusion filter existed are still in the table until the purge runs,
  // and consolidation is exactly the path that would launder one of them into
  // a durable core memory.
  const log = sessions
    .slice()
    .reverse() // chronological for the model
    .filter((s) => memoryExclusionReasons(s.summary).length === 0)
    .map((s) => `- (${s.frame_tag}) ${s.summary}`)
    .join("\n");
  if (!log) {
    console.warn("core memory reflection returned null: no session rows passed the exclusion filter");
    return null;
  }

  const pinnedBlock = pinned.length
    ? "\nAlready pinned by the user (do NOT repeat or restate these):\n" +
      pinned.map((p) => `- ${p.text}`).join("\n")
    : "";
  const continuityBlock = unpinned.length
    ? "\nCurrent working set (for wording continuity only — keep what the sessions still support, drop what they don't):\n" +
      unpinned.map((u) => `- ${u.text}`).join("\n")
    : "";

  const system =
    "You maintain a short set of CORE MEMORIES about a person for a warm AI friend. " +
    "Re-derive the set ONLY from the SESSION LOG below (the ground truth). The current " +
    "working set is for wording continuity only — never invent anything the sessions don't support. " +
    `Choose the ${MAX_CORE} (or fewer) that genuinely carry — what matters to this person, ` +
    "what they keep returning to, what shifted for them. Weight breakthrough and challenge moments. " +
    "Frame everything warm and neutral: what matters to them, not a sad story about them. " +
    "Never crystallize a bleak read of someone. " +
    'Reply with ONLY a JSON array, no markdown: ' +
    '[{"text":"<one sentence, warm, second person or about them>","why_it_carries":"<short reason this one matters>"}]' +
    "\n\n" + MEMORY_EXCLUSION_NOTE.replace(
      'return {"summary": "", "frame_tag": "routine"}',
      "return one fewer item"
    );

  const userMsg = `SESSION LOG (oldest to newest):\n${log}${pinnedBlock}${continuityBlock}`;

  const data = await openrouterChat(AI_MODEL_CONSOLIDATION,
    [
      { role: "system", content: system },
      { role: "user", content: userMsg },
    ],
    {
      max_tokens: CONSOLIDATION_MAX_TOKENS,
      temperature: CONSOLIDATION_TEMPERATURE,
      // No reasoning: keep the whole budget for the JSON array output.
      reasoning: { enabled: false },
    }
  );

  if (!data) {
    warnReflectNull("no data from openrouterChat", data, "");
    return null;
  }

  let raw = data.choices?.[0]?.message?.content?.trim();
  if (!raw) {
    warnReflectNull("empty content", data, "");
    return null;
  }
  const rawContent = raw;
  // Strip code fences, then extract the JSON array — robust to any scaffold
  // wrapper or reasoning prefix. Inner tags are cleaned off each field below.
  raw = raw.replace(/```json|```/g, "").trim();
  const jsonMatch = raw.match(/\[[\s\S]*\]/);
  if (!jsonMatch) {
    warnReflectNull("no JSON array found", data, rawContent);
    return null;
  }
  raw = jsonMatch[0];

  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    warnReflectNull("JSON.parse failed", data, rawContent);
    return null;
  }
  if (!Array.isArray(parsed)) {
    warnReflectNull("parsed value is not an array", data, rawContent);
    return null;
  }
  return parsed
    .map((d) => ({
      text: d && d.text ? stripModelTags(String(d.text)).slice(0, 400) : "",
      why_it_carries: d && d.why_it_carries ? stripModelTags(String(d.why_it_carries)).slice(0, 300) : null,
    }))
    .filter((d) => d.text.trim())
    // Enforcement half of the exclusion filter (Addendum C1/C5). Core
    // memories are the DURABLE tier — a governed fact that leaks in here
    // outlives every session memory it was derived from — so an item that
    // trips a rule is dropped and the set simply comes back one shorter.
    // why_it_carries is checked too: "matters because they're 14" is the
    // same leak wearing a different key.
    .filter((d) => {
      const reasons = memoryExclusionReasons(
        d.text + " " + (d.why_it_carries || "")
      );
      if (reasons.length > 0) {
        console.warn("core memory rejected by exclusion filter:", JSON.stringify({ reasons }));
        return false;
      }
      return true;
    });
}

/**
 * One warn line per null path in reflect(). Logs ONLY the path, the
 * finish_reason and the content length: never the model's text or any
 * memory content (privacy policy).
 */
function warnReflectNull(path, data, content) {
  console.warn(
    `core memory reflection returned null: ${path}`,
    JSON.stringify({
      finish_reason: data?.choices?.[0]?.finish_reason || "missing",
      content_len: typeof content === "string" ? content.length : 0,
    })
  );
}
