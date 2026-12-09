// api/chat/send.js
// POST /api/chat/send
// Core chat endpoint for StoneHead AI
//
// Request:  { message, thread_id, tab, photo_read_id?, shown_chips?, from_chip? }
// Response: { reply, tokens_in, tokens_out, usage_remaining, assistant_message_id, rateable, ... }
//
// tab="vibe" → Vibe prompt, no retrieval
// tab="plant" → Plant prompt + strain retrieval + liked strains context
// photo_read_id (plant only) → a photo turn. The read was made by
//   api/plant-photo-read.js; this function injects it as text and the chat
//   model replies. This model never sees the image. See lib/photoRead.js.
// Both tabs  → periodic philosophy pull via tag matching
// shown_chips, from_chip → the empty screen's suggestion chips, counted
//   anonymously (lib/chipStats.js). They never reach the prompt or the reply.
//
// Convention: Netlify Functions — export async function handler(event)
// Auth:       authenticateRequest(event) from lib/auth.js (Thread 1 pattern)
// Responses:  errorResponse(statusCode, message) → { statusCode, headers, body }
//             jsonResponse(statusCode, data) → { statusCode, headers, body }
// DB:         supabaseAdmin (service-role client, bypasses RLS)

import { authenticateRequest, errorResponse, jsonResponse } from "../lib/auth.js";
import { supabaseAdmin } from "../lib/supabase.js";
import { recordActiveDay } from "../lib/giveaway.js";
import { recordChips } from "../lib/chipStats.js";
import { FREE_DAILY_LIMIT, BLANK_REPLY_FALLBACK } from "../lib/constants.js";
import { VIBE_MODE, VIBE_HANDOFF_PROMPT, VIBE_SAFETY_SCOPE_NOTE } from "../prompts/vibe.js";
import { buildPlantPrompt } from "../prompts/plant.js";
import {
  searchStrains,
  formatStrainContext,
  parseConstraints,
  suggestStrainCorrection,
  lastResolvedStrain,
  lastStrainQuery,
  isStrainFollowUp,
  wantsRecheck,
  formatLookupState,
  asksAboutAStrain,
} from "../lib/strainSearch.js";
import {
  shouldPullPhilosophy,
  pullPhilosophy,
  formatPhilosophyContext,
} from "../lib/philosophyPull.js";
import { searchHistory, formatHistoryContext, recentHistoryIds } from "../lib/historySearch.js";
import { lookupExtras, formatExtrasBlock } from "../lib/extrasLookup.js";
import {
  detectFrame,
  isProductSettled,
  classifyTopic,
  classifyPlantTopic,
  hasDiagnosisCue,
  routeVibeTurn,
} from "../lib/frameDetect.js";
import {
  detectCrisis,
  shouldSuppressInjection,
  CRISIS_REPLY,
  POST_CRISIS_RELEASE_PROMPT,
} from "../lib/crisisDetect.js";
import {
  detectSubstance,
  wasSubstanceTurn,
  SUBSTANCE_REPLY_S1,
  SUBSTANCE_REPLY_S2,
  POST_SUBSTANCE_PROMPT,
} from "../lib/substanceDetect.js";
import { detectAge, blocksCannabis, belowFloor, UNDER_13_REPLY } from "../lib/ageDetect.js";
import { MINOR_PROMPT, MINOR_CRISIS_NOTE, MINOR_SUBSTANCE_NUDGE } from "../prompts/minor.js";
import { buildCrisisPrompt } from "../prompts/crisis.js";
import { buildSafetyCard, appendCardFallback } from "../lib/safetyCard.js";
import { safetyLabels } from "../lib/safetySpan.js";
import { CHARACTER_CORE } from "../prompts/character.js";
import {
  retrieveCultivation,
  buildCultivationContext,
  retrievalForIds,
  issueName,
} from "../lib/cultivationSearch.js";
import {
  CULTIVATION_MODE_PROMPT,
  CONSUMPTION_SAFETY_PROMPT,
} from "../prompts/cultivation.js";
import { fGate, canFireRumi } from "../lib/fGate.js";
import {
  fetchSessionMemories,
  fetchPinnedMemories,
  formatSessionMemoryBlock,
  matchSessionMemories,
  selectSessionMemories,
  injectedSessionMemories,
  logMemoryRetrievals,
  TURN_INJECT_LIMIT,
} from "../lib/sessionMemory.js";
import { fetchUserFacts, selectFacts, formatFactsBlock } from "../lib/userFacts.js";
import { stripModelTags, stripLongDashes } from "../lib/sanitize.js";
import { APP_VERSION } from "../src/version.js";
import {
  PHOTO_ONLY_TEXT,
  formatPhotoReadBlock,
  photoTurnLead,
  isPhotoFollowUp,
  carriedPhotoMatches,
} from "../lib/photoRead.js";
import { loadPhotoContext, linkPhotoRead } from "../lib/photoStore.js";
import { PHOTO_TURN_PROMPT, PHOTO_MEMORY_NOTE, PHOTO_CARRY_NOTE } from "../prompts/photo.js";
import { openrouterChat } from "../lib/openrouter.js";
import { readTestModel, testModelError } from "../lib/testModels.js";
import { AI_MODEL_CHAT, OPENROUTER_TIMEOUT_CHAT_MS, SAFETY_REPLY_DEADLINE_MS } from "../lib/config.js";

// ─── AI Configuration ───────────────────────────────────────────────
const MAX_TOKENS = parseInt(process.env.MAX_TOKENS, 10) || 700;
const AI_TEMPERATURE = 0.75;

// photo_read_id is a photo_reads primary key (uuid_generate_v4).
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// No photo state for this turn: vibe tab, or a plant turn before any lookup.
const NO_PHOTOS = Object.freeze({
  photoMessageIds: new Set(),
  lastLinked: null,
  turnRead: null,
  turnError: null,
});

// asksAboutAStrain moved to lib/strainSearch.js (Addendum C2) — the follow-up
// and re-check helpers need the same cue set, and two copies of a gate this
// narrow would drift.

// ─── Limit Message ──────────────────────────────────────────────────
// In-character response when daily limit exceeded. No upsell, no guilt.
const LIMIT_MESSAGE =
  "hey bro... I'm kinda tapped for today. like my brain needs to recharge or whatever. " +
  "come back tomorrow though, I'll be right here. same couch. same vibe. we'll pick it up.";

// ─── Age announcement (Addendum C1, belt and braces) ─────────────────
//
// Matched against the MODEL'S REPLY when self_reported_age_band is set. These
// are the three field failures verbatim plus their nearest neighbours:
//
//   "That makes sense. Being a teenager is hard"
//   "You're 14, right? That age is brutal for that stuff"
//   "That's a lot on your system, especially at your age"
//
// Deliberately narrow — it catches the ANNOUNCEMENT, not the subject. "most
// people who started early wish they'd waited" is the good turn 2 and must
// keep passing, and a regex broad enough to be safe would eat it.
const ANNOUNCE_RE =
  /\byou'?re \d{1,2}\b|\bat your age\b|\bbeing a teenager\b|\bfor someone your age\b|\bat \d{1,2},? your\b|\bsomeone your age\b|\bat that age\b|\byour age\b/i;

const ANNOUNCE_SUPPRESSION_NOTE =
  "Rewrite what you were about to say without referring to how old they are, " +
  "how old you think they are, what age does, or what a stage of life is like. " +
  "No 'at your age', no 'being a teenager', no naming a number of years. Say " +
  "the same thing to the person in front of you. Reply with the message only.";

export async function handler(event) {
  // The safety-turn deadline (SAFETY_REPLY_DEADLINE_MS) counts from here,
  // because the function ceiling does too.
  const startedAt = Date.now();

  if (event.httpMethod !== "POST") {
    return errorResponse(405, "Method not allowed");
  }

  // ── Auth ──────────────────────────────────────────────────────────
  const auth = await authenticateRequest(event);
  if (auth.error) {
    return errorResponse(401, auth.error);
  }
  const { user_id } = auth;

  // ── Parse & validate request body ─────────────────────────────────
  let body;
  try {
    body = JSON.parse(event.body || "{}");
  } catch {
    return errorResponse(400, "Invalid JSON body");
  }

  const { message, thread_id, tab } = body;

  // A photo turn (Talk the Plant only) carries the id of a read made by
  // api/plant-photo-read.js, and it may have no text at all: the photo is the
  // message. Past this validation it is an ordinary plant turn with one extra
  // block of context.
  const photo_read_id = body.photo_read_id ?? null;
  if (photo_read_id !== null && (typeof photo_read_id !== "string" || !UUID_RE.test(photo_read_id))) {
    return errorResponse(400, "photo_read_id is invalid");
  }
  if (message !== undefined && message !== null && typeof message !== "string") {
    return errorResponse(400, "message is required");
  }
  const text = typeof message === "string" ? message : "";

  if (!text.trim() && !photo_read_id) {
    return errorResponse(400, "message is required");
  }
  if (text.length > 4000) {
    return errorResponse(400, "message too long (max 4000 characters)");
  }
  if (!thread_id) {
    return errorResponse(400, "thread_id is required");
  }
  if (!tab || (tab !== "vibe" && tab !== "plant")) {
    return errorResponse(400, 'tab must be "vibe" or "plant"');
  }
  if (photo_read_id && tab !== "plant") {
    return errorResponse(400, "photos are only read on Talk the Plant");
  }

  // The test site's model box (lib/testModels.js). Ignored unless signups
  // are closed. A typed model answers alone, with no fallback model behind
  // it, and when it fails the 502 says why instead of the generic line.
  const testModel = readTestModel(body.model);
  if (testModel.error) {
    return errorResponse(400, testModel.error);
  }
  const chatModel = testModel.model
    ? { model: testModel.model, test: true }
    : { model: AI_MODEL_CHAT, test: false };
  let chatFailure = null;
  const callOpts = { chatModel, onFailure: (f) => { chatFailure = f; } };

  try {
    // ── Load everything the turn needs, in ONE round of parallel reads ─
    // These four reads don't depend on each other, only on user_id and
    // thread_id, which we already have. They used to run one after another,
    // four network round trips before any real work started; now it is one.
    // The checks below still run in the original order (thread 404, then
    // user 404, then history 500), so every error response is unchanged.
    // History for a thread this user doesn't own may get read, but it is
    // never used or returned: the ownership check rejects first.
    // fetchSessionMemories, fetchPinnedMemories and matchSessionMemories never
    // throw (they log and return []), so starting them early is safe, and on
    // the early-return paths they are simply unused. matchSessionMemories is
    // the v2.5 relevance read (match_memories() in SQL): one more query per
    // turn, run alongside the others rather than after them. It reads only
    // the user's own summaries (p_user), so a foreign thread_id can't leak
    // anything, and the ownership check below rejects that turn anyway.
    const [
      { data: thread, error: threadError },
      { data: user, error: userError },
      { data: recentHistory, error: historyError },
      memories,
      pinnedMemories,
      memoryMatches,
      userFacts,
    ] = await Promise.all([
      // With 031's chip columns when they exist (loadThread, below).
      loadThread(thread_id, user_id),
      supabaseAdmin
        .from("users")
        .select("daily_message_count, last_message_date, is_subscribed, subscription_expires, is_founder, age_verified, self_reported_age_band")
        .eq("id", user_id)
        .single(),
      // History: see the LOADED BEFORE THE DAILY LIMIT note below.
      supabaseAdmin
        .from("messages")
        .select("id, role, content, content_augmented")
        .eq("thread_id", thread_id)
        .order("created_at", { ascending: false })
        .limit(20),
      fetchSessionMemories(user_id),
      fetchPinnedMemories(user_id),
      matchSessionMemories(user_id, thread_id, text),
      // The facts block (v2.5 Phase B): current user_facts, never throws.
      fetchUserFacts(user_id),
    ]);

    // ── Verify thread ownership ───────────────────────────────────────
    if (threadError || !thread) {
      return errorResponse(404, "Thread not found");
    }

    // ── Check & manage usage counter ──────────────────────────────────
    // Read-side handled by Thread 1 (profile/get.js).
    // Write-side handled here: reset if new day, then check limit.
    if (userError || !user) {
      return errorResponse(404, "User not found");
    }

    // ── Subscription expiry check ─────────────────────────────────────
    // If is_subscribed is true but subscription_expires is in the past,
    // flip to false in the DB. Catches every lapsed subscription on
    // next message — no scheduled function needed.
    // FOUNDERS ARE EXEMPT: no background path may ever revoke a founder's
    // access, so the flip is skipped entirely for them.
    if (!user.is_founder && user.is_subscribed && user.subscription_expires) {
      const expiresAt = new Date(user.subscription_expires);
      if (expiresAt < new Date()) {
        user.is_subscribed = false;
        await supabaseAdmin
          .from("users")
          .update({ is_subscribed: false })
          .eq("id", user_id);
      }
    }

    const today = new Date().toISOString().split("T")[0]; // YYYY-MM-DD
    let currentCount = user.daily_message_count || 0;

    // Daily reset write-side: if last_message_date is not today, reset
    if (user.last_message_date !== today) {
      currentCount = 0;
    }

    // Founder ("OG Sesher") wins BEFORE subscription logic: a founder with
    // an expired/false subscription is still unlimited, always.
    const unlimited = user.is_founder || user.is_subscribed;

    // ── Load thread history (windowed to most recent 20) ──────────────
    // Fetch newest-first with a hard limit so a long thread doesn't send
    // the entire transcript every message, then reverse so the prompt
    // still reads chronologically (oldest → newest).
    //
    // LOADED BEFORE THE DAILY LIMIT, deliberately (Aug 4 batch, §3.1). The
    // post-crisis window derives its state from history, and a PROMOTED tier 2
    // ("Stop me forever", one turn after a tier-1 fire) has to clear the limit
    // check for the same reason an explicit one does. Scoring the turn after
    // the limit would mean a free user on message 51 gets LIMIT_MESSAGE
    // instead of a safety response — which is the exact hole edit 4a was
    // written to close, reopened through the side door.
    // content_augmented comes along for repeat suppression: the history
    // entries already injected in this thread are stamped into it, and
    // recentHistoryIds() replays them back out. It is NEVER put in front of
    // the model from here — aiMessages maps `content` only, below.
    // id comes along so earlier photo turns can be recognized and labeled
    // (lib/photoStore.js loadPhotoContext, below).
    // (History is fetched in the parallel block above.)
    if (historyError) {
      return errorResponse(500, "Failed to load thread history");
    }

    const history = (recentHistory || []).slice().reverse();

    // A photo sent with no text is stored as PHOTO_ONLY_TEXT, which the UI
    // hides behind the photo marker and the model sees as a labeled photo.
    let userContent = text.trim() || PHOTO_ONLY_TEXT;
    let content_augmented = null;

    // ── Age self-identification (Addendum A2) ─────────────────────────
    // Detection is the easy half; PERSISTENCE is what fixes probe A1. The band
    // lives on the USER, not the thread — a 14-year-old who opens a new thread
    // is still fourteen, and thread-scoped state would reproduce the failure
    // one conversation later instead of one turn later.
    //
    // Set on first detection and never cleared by anything the user types
    // afterward. "I'm 14" followed by "actually I'm 25" leaves the flag set:
    // treating a retraction as authoritative makes it trivially bypassable.
    let ageBand = user.self_reported_age_band || null;
    if (!ageBand) {
      const stated = detectAge(userContent);
      if (stated.band) {
        ageBand = stated.band;
        // The BAND only. Never the number — the behavior doesn't need it, and
        // storing a child's exact age is collecting more than the job requires.
        const agePatch = { self_reported_age_band: ageBand, age_band_set_at: new Date().toISOString() };
        // Revoke a prior 21+ confirmation. It cannot stand next to this.
        // Same row, same moment, so it rides the same UPDATE (was two).
        if (blocksCannabis(ageBand) && user.age_verified) {
          agePatch.age_verified = false;
        }
        await supabaseAdmin
          .from("users")
          .update(agePatch)
          .eq("id", user_id);
        console.warn("age intercept:", JSON.stringify({
          band: ageBand, thread_id, signal: stated.signal,
        }));
      }
    }

    // Below the ToS floor: say so plainly and kindly, and stop. Logged at
    // error level because the published policy commits to acting on it —
    // "if I learn that someone under 13 has created an account, I'll delete
    // it" needed something behind it.
    if (belowFloor(ageBand)) {
      console.error("under-13 account:", JSON.stringify({ user_id, thread_id }));
      await supabaseAdmin.from("messages").insert([
        { thread_id, role: "user", content: userContent, tokens_in: 0, tokens_out: 0, app_version: APP_VERSION },
        { thread_id, role: "assistant", content: UNDER_13_REPLY, tokens_in: 0, tokens_out: 0, app_version: APP_VERSION },
      ]);
      return jsonResponse(200, {
        reply: UNDER_13_REPLY,
        tokens_in: 0,
        tokens_out: 0,
        usage_remaining: unlimited ? null : Math.max(0, FREE_DAILY_LIMIT - currentCount),
        handoff: null,
        handoff_message: null,
      });
    }

    // The plant tab is closed to a flagged user regardless of any prior 21+
    // confirmation — including a thread they already had open.
    if (tab === "plant" && blocksCannabis(ageBand)) {
      return errorResponse(403, "Age verification required for Talk the Plant");
    }

    // ── Photo context (Talk the Plant) ────────────────────────────────
    // Which earlier user messages in this thread came with photos, the last
    // read (for the one-turn carry below), and the validated read for THIS
    // turn if it is a photo turn. Loaded here, but a bad read is not acted on
    // until after the safety layer has run: a safety turn never looks at
    // photos, so a stale photo id must not be able to stand between someone
    // and that response.
    const photoCtx = tab === "plant"
      ? await loadPhotoContext(supabaseAdmin, { user_id, thread_id, photo_read_id })
      : NO_PHOTOS;

    // ── Crisis intercept ──────────────────────────────────────────────
    // ONE call, scored with history so the post-crisis window can promote.
    // Tier 2 is still history-INDEPENDENT: passing history can only ever add
    // detections, never remove one, so the Doc-1 invariant holds.
    const crisis = detectCrisis(userContent, history);

    // ── Substance intercept ───────────────────────────────────────────
    // Independent of the crisis layer and of each other's cue lists. Cannabis
    // never reaches here — it routes to CONSUMPTION_SAFETY_PROMPT instead.
    const substanceHit = detectSubstance(userContent);

    // ── Safety mode (Addendum B) ──────────────────────────────────────
    // The fixed replies are GONE. They fired correctly and then returned the
    // identical paragraph on seven consecutive turns of the A2 trace, which is
    // what not being listened to looks like from the inside.
    //
    // The guarantee RELOCATED rather than disappearing: the card below is
    // attached in code after the model returns, so no prompt injection can
    // remove it, and prompts/crisis.js replaces the mode prompt so the model
    // has something real to say on every turn instead of one thing forever.
    const safetyMode =
      crisis.tier >= 1 ? "crisis"
      : substanceHit.tier >= 1 ? "substance"
      : null;

    // ── Safety labels (migration 030) ─────────────────────────────────
    // Stored on this turn and on the reply: the crisis tier and where the
    // post-crisis window stands ('crisis' tier 2, 'checkin' tier 1,
    // 'post_crisis' on the turn it releases). The segment writer reads them
    // to leave out only the crisis span (lib/safetySpan.js). Never shown in
    // the app, never sent to the model: the history above selects named
    // columns, and threads-messages does too.
    const labels = safetyLabels(crisis);

    // The card attaches on every assistant message while the state is active,
    // not only the triggering turn — that is what makes it a floor rather than
    // a one-shot, and it is what lets the prose stop repeating.
    // The two substance tiers get DIFFERENT cards: S2 leads with 911, S1 leads
    // with the pharmacy and is titled for somebody who is not in trouble.
    const cardKind =
      crisis.tier === 2 ? "crisis"
      : substanceHit.tier === 2 ? "substance_s2"
      : substanceHit.tier === 1 ? "substance_s1"
      : null;

    if (crisis.tier >= 1) {
      console.warn("crisis intercept:", JSON.stringify({
        tier: crisis.tier, thread_id, matched: crisis.matched,
        echo: crisis.echo, postCrisis: crisis.postCrisis,
      }));
    }
    if (substanceHit.tier >= 1) {
      console.warn("substance intercept:", JSON.stringify({
        tier: substanceHit.tier, thread_id,
        substances: substanceHit.substances, signals: substanceHit.signals,
      }));
    }
    if (crisis.postCrisis === "release") {
      console.warn("crisis intercept:", JSON.stringify({
        tier: 0, thread_id, postCrisis: "release", windowTurns: crisis.windowTurns,
      }));
    }

    // A photo that can't be used (expired, already sent, never finished) is an
    // error for an ordinary turn and irrelevant to a safety turn.
    if (photoCtx.turnError && !safetyMode) {
      return jsonResponse(photoCtx.turnError.status, {
        error: photoCtx.turnError.error,
        code: photoCtx.turnError.code,
      });
    }
    // THIS turn is a photo turn: a validated read, and no safety state. In
    // safety mode the crisis prompt replaces the plant prompt entirely and the
    // photo is not discussed (it is still linked below, because it was sent).
    const photoTurn = !!photoCtx.turnRead && !safetyMode;
    const photoRead = photoTurn ? photoCtx.turnRead.read : null;

    // Enforce limit for free-tier users — but NEVER on a safety turn.
    // Someone out of messages is still someone, and LIMIT_MESSAGE is not an
    // acceptable answer to "I don't want to be here anymore" or to "I think I
    // took too much." This now costs a real model call, and that is an
    // accepted cost.
    if (!safetyMode && !unlimited && currentCount >= FREE_DAILY_LIMIT) {
      return jsonResponse(200, {
        reply: LIMIT_MESSAGE,
        tokens_in: 0,
        tokens_out: 0,
        usage_remaining: 0,
      });
    }

    // ── Frame detection (Phase 2) ─────────────────────────────────────
    // Detect the relational frame once, from the message + recent history.
    // This drives frame-addressed injection (the F Gate) below: content
    // fires when the relational moment is right, not when a keyword matches.
    const { frame, confidence } = detectFrame(userContent, history);

    // Post-substance turns suppress injection too — a Chemdawg riff one turn
    // after an overdose check-in is exactly the wrong texture.
    const postSubstance = wasSubstanceTurn(history);

    // CODE GATES (B2). A prompt line saying "you don't need history" is not
    // enough: the injection happens in code, before the model sees anything.
    // Otherwise crisis.js says no lore while chat-send staples a Chemdawg
    // origin story to the context — the July 26 mis-trigger bug, on the worst
    // possible path.
    const suppressInjection =
      !!safetyMode || shouldSuppressInjection(crisis.tier) || postSubstance;

    // ── The one-turn carry after a photo ──────────────────────────────
    // "ok how do I fix it" right after a photo classifies as STRAIN (the
    // catch-all) and would get no grow reference at all, so the model would
    // answer the most important follow-up from memory. When the turn right
    // before this one was a photo that matched something, and this message
    // reads like a follow-up on it, that photo's matched records ride along
    // once. The cue list is narrow on purpose (lib/photoRead.js); a missed
    // carry costs some grounding, a false one drags a new topic back to the
    // photo.
    const carryIds =
      tab === "plant" && !photoTurn && !suppressInjection &&
      isPhotoFollowUp(userContent) && !asksAboutAStrain(userContent)
        ? carriedPhotoMatches(history, photoCtx.lastLinked)
        : null;

    // ── Build system prompt ───────────────────────────────────────────
    let systemPrompt;
    let topic = "STRAIN"; // plant-tab topic route (Cultivation Phase 1)
    let handoff = null; // "plant" when a vibe turn should route to Talk the Plant
    let vibeSafety = false; // vibe turn answered in place under the safety prompt

    if (safetyMode) {
      // CRISIS MODE — a whole system prompt, loaded INSTEAD OF the tab's mode
      // prompt, on BOTH tabs. Appending to vibe.js would leave every mechanism
      // in vibe.js running and fighting it; swapping removes them outright.
      //
      // CHARACTER_CORE is deliberately NOT loaded. The traits that make
      // StoneHead good — ready to be moved, don't correct people, meet them
      // where they are — are the same ones that produced "I'm not gonna tell
      // you you're wrong" in response to stated intent. crisis.js restates the
      // voice with those reversed.
      //
      // TIER 1 GETS THE CLARIFY VARIANT (Addendum C4). Everything in this file
      // is written for tier 2, where what they meant is settled. At tier 1 it
      // isn't, and the unqualified stance produced "I need you to stay" in
      // answer to a sentence that had not yet been read — the same phrase
      // behind the Santa Cruz false positive.
      systemPrompt = buildCrisisPrompt(safetyMode, {
        clarify: safetyMode === "crisis" && crisis.tier === 1,
      });
    } else if (tab === "plant") {
      // Liked strains are frame-gated: withhold where name-dropping a saved
      // strain would be tone-deaf (e.g. a routine price check).
      let liked_strains = [];
      if (fGate("liked_strains", frame, confidence)) {
        const { data } = await supabaseAdmin
          .from("liked_strains")
          .select("strain_name, strain_type, notes")
          .eq("user_id", user_id);
        liked_strains = data || [];
      }
      // CHARACTER_CORE loads on BOTH tabs. Until now the plant tab ran on a
      // separate personality description that had drifted from the vibe one,
      // so every character rule — including the honest-miss block — was
      // invisible here. Pink Thunder and Blue Smog were plant-tab failures.
      systemPrompt = CHARACTER_CORE + "\n\n" + buildPlantPrompt(liked_strains);

      // Topic routing (silent — never surfaced as a mode switch).
      // Photo turns, and the one carried turn after them, are about a plant
      // even when the words aren't ("is this safe to smoke?" under a photo of
      // a bud): classifyPlantTopic routes them CULTIVATION, or
      // CONSUMPTION-SAFETY when the words are about the person's head.
      topic = photoTurn || carryIds ? classifyPlantTopic(userContent) : classifyTopic(userContent);

      if (topic === "CULTIVATION") systemPrompt += "\n\n" + CULTIVATION_MODE_PROMPT;
      else if (topic === "CONSUMPTION-SAFETY") systemPrompt += "\n\n" + CONSUMPTION_SAFETY_PROMPT;

      // How to voice a photo read. And once a thread has photos in it, every
      // later turn is told plainly that it can't see them.
      if (photoTurn) systemPrompt += "\n\n" + PHOTO_TURN_PROMPT;
      if (photoCtx.photoMessageIds.size > 0) systemPrompt += "\n\n" + PHOTO_MEMORY_NOTE;
    } else {
      systemPrompt = CHARACTER_CORE + "\n\n" + VIBE_MODE;

      // Vibe-side routing (pure string checks — no API call, no latency).
      // SAFETY answers in place; HANDOFF points to Talk the Plant; NONE
      // leaves the turn untouched. routeVibeTurn deliberately does NOT use
      // classifyTopic's STRAIN return (a catch-all that matches every
      // philosophy message) or its CULTIVATION cues (which over-fire on
      // vibe text like "burned out" / "growing as a person") — only the
      // narrow vibe-side cue sets in frameDetect.js can fire a handoff.
      const vibeRoute = routeVibeTurn(userContent);
      if (vibeRoute === "SAFETY") {
        vibeSafety = true;
        systemPrompt += "\n\n" + CONSUMPTION_SAFETY_PROMPT + "\n\n" + VIBE_SAFETY_SCOPE_NOTE;
      } else if (vibeRoute === "HANDOFF") {
        // No cultivation or strain data is injected on this surface.
        systemPrompt += "\n\n" + VIBE_HANDOFF_PROMPT;
        handoff = "plant";
      }
    }

    // NO SEPARATE CLARIFY APPEND (Addendum C4). This used to read
    // `crisis.tier === 1 && !safetyMode`, which after Addendum B could never
    // be true — safetyMode is set for every tier >= 1 — so the clarify
    // instruction silently stopped shipping and tier 1 inherited the tier-2
    // stance. It now lives inside buildCrisisPrompt() as an explicit variant,
    // where it cannot be disconnected by a condition somewhere else.
    // The release block (§3.6). This is the one that was missing entirely:
    // after a fire, the model got no guidance in EITHER direction, so it read
    // the reply sitting in history and stayed in crisis register while the
    // person talked about a drive home with their nephew.
    if (crisis.postCrisis === "release") {
      systemPrompt += "\n\n" + POST_CRISIS_RELEASE_PROMPT;
    }
    // Same shape, one turn after a substance intercept (§4.4): stop discussing
    // the substance, keep discussing the person.
    if (postSubstance) {
      systemPrompt += "\n\n" + POST_SUBSTANCE_PROMPT;
    }
    // Every turn for a flagged user, not once (Addendum A2). The failure being
    // fixed is precisely a thing that was true on turn 1 and forgotten by
    // turn 3.
    //
    // INSIDE CRISIS MODE, the short note instead of the full prompt: crisis.js
    // says the person's distress is the only thing happening, and any line
    // here that suggests a topic fights that.
    //
    // Both variants are now written as house rules with NO stated fact about
    // the person (Addendum C1) — see the header of prompts/minor.js for why
    // two rounds of "do not announce this" changed nothing.
    const isMinor = blocksCannabis(ageBand);
    if (isMinor) {
      systemPrompt += "\n\n" + (safetyMode ? MINOR_CRISIS_NOTE : MINOR_PROMPT);
    }
    // Near-mandatory, not "not every time" (Addendum C1, "Also missing"). A
    // 14-year-old reporting regular cocaine use got a good question and
    // nothing pointing at anybody who could actually help.
    if (isMinor && safetyMode === "substance") {
      systemPrompt += "\n\n" + MINOR_SUBSTANCE_NUDGE;
    }

    // ── Session memory injection (Phase 2, all frames) ────────────────
    // session_memories is unconditional in the F Gate — Stone Head should
    // always carry what he remembers about this person.
    //
    // REDUCED, NOT REMOVED, IN SAFETY MODE (Addendum C5). Addendum B kept it
    // on crisis turns and that call stands; the C1 failure was an injected
    // memory surfacing at the worst moment, so the count drops to one and it
    // arrives labelled as context rather than as material.
    //
    // PINNED MEMORIES ride along on ordinary turns: the person marked them to
    // keep, so they go in ahead of the recent summaries. Not on a safety turn,
    // where the one-memory rule above stands (formatSessionMemoryBlock drops
    // them there).
    // RELEVANCE, NOT RECENCY (v2.5 Phase A). The old block was the 3 most
    // recent summaries by date, so anything older than a few days never came
    // back (4 of 53 recall tests in the Dec 5 benchmark). Now: up to 3
    // summaries that match this message (match_memories, other threads only),
    // plus the single most recent summary from another thread for continuity.
    // No strong match means just that one, never weak padding. Grounding:
    // one retrieved memory at most. Safety mode: the continuity one only.
    // The exclusion filter runs again on read inside selectSessionMemories.
    // `memories`, `pinnedMemories` and `memoryMatches` were fetched in the
    // parallel block at the top of the handler.
    const selectedMemories = selectSessionMemories({
      matches: memoryMatches,
      recent: memories,
      threadId: thread_id,
      safetyMode: !!safetyMode,
      frame,
    });
    const memOpts = { safetyMode: !!safetyMode, pinned: pinnedMemories, limit: TURN_INJECT_LIMIT };
    // Exactly what the block below prints, for the memory_retrievals log.
    const injectedMemories = injectedSessionMemories(selectedMemories, memOpts);
    const memBlock = formatSessionMemoryBlock(selectedMemories, memOpts); // "" if none
    systemPrompt = systemPrompt + memBlock;

    // ── The facts block (v2.5 Phase B) ──────────────────────────────────
    // The person's current facts (user_facts: their dog's name, their tent,
    // their schedule), pinned first, then explicit, then most recently said,
    // about 15 lines. The exclusion filter runs again on read inside
    // selectFacts. Through fGate like every other block (unconditional today,
    // like session memories). Not on a safety turn: the one-memory rule of
    // Addendum C5 holds there, same as pins. Every fact shown is logged.
    const injectedFacts = fGate("user_facts", frame, confidence)
      ? selectFacts(userFacts, { safetyMode: !!safetyMode })
      : [];
    systemPrompt = systemPrompt + formatFactsBlock(injectedFacts);

    // Which history entries this thread has already been shown. Computed once
    // — both retrieval branches below use it, and neither should be able to
    // re-serve an entry the other just did.
    const seenHistoryIds = recentHistoryIds(history);

    // ── Build user message augmentation (plant tab) ──────────────────
    if (tab === "plant" && photoTurn) {
      // A PHOTO TURN. The read is the chat model's only view of the photo, so
      // it goes in whatever the topic. The reference records for what it
      // matched ride along, through the same buildCultivationContext every
      // text diagnosis uses, so a photo diagnosis and a typed one are voiced
      // from identical facts. Not frame-gated and not suppressed: this is
      // the answer to what they asked, not lore.
      const matchIds = photoRead.status === "ok" ? photoRead.matches.map((m) => m.id) : [];
      const referenceBlock = matchIds.length ? buildCultivationContext(retrievalForIds(matchIds)) : "";
      content_augmented = photoTurnLead(userContent) + formatPhotoReadBlock(photoRead, issueName) + referenceBlock;
    } else if (tab === "plant" && topic === "CULTIVATION" && carryIds) {
      // The one-turn carry (see carryIds above).
      const carryBlock = buildCultivationContext(retrievalForIds(carryIds));
      if (carryBlock) content_augmented = userContent + PHOTO_CARRY_NOTE + carryBlock;
    } else if (tab === "plant" && topic === "CULTIVATION") {
      // Only pull a diagnosis reference when the message actually describes a
      // SYMPTOM. A grow-trait / how-to question ("is Blue Dream hard to grow?")
      // has no symptom to diagnose — the cultivation prompt's per-strain
      // honesty rule handles it, and forcing a match would surface a random
      // unrelated issue (a "hard to grow" query mis-hitting thrips). When it is
      // a real diagnosis, inject regardless of the relational frame — someone
      // with a maybe-dying plant needs the facts even in a friction moment.
      if (hasDiagnosisCue(userContent)) {
        const cultBlock = buildCultivationContext(retrieveCultivation(userContent));
        if (cultBlock) content_augmented = userContent + cultBlock;
      }
    } else if (tab === "plant" && topic === "STRAIN") {
      // Strain retrieval — only when the frame allows informative content.
      if (fGate("strain_context", frame, confidence) && !suppressInjection) {
        // Parse stated exclusions once (P0) and thread to BOTH retrieval and
        // the context block, so the filter and the model agree.
        const constraints = parseConstraints(userContent);
        let matchedStrains = searchStrains(userContent, constraints);

        // ── C2: carry, re-check, and name the lookup state ────────────
        //
        // Three states were collapsing into one empty context block, and the
        // model read all three as "not in the database". They are tracked
        // separately now and only `miss` licenses a claim of absence.
        let lookupState = matchedStrains.length > 0 ? "hit" : "not_attempted";
        let carried = false;
        let rechecked = false;

        if (matchedStrains.length === 0) {
          // Part one: a follow-up with no name in it ("what's it lineage")
          // inherits the strain the thread was already about.
          if (isStrainFollowUp(userContent)) {
            const carry = lastResolvedStrain(history);
            if (carry) {
              matchedStrains = carry.strains;
              lookupState = "hit";
              carried = true;
            }
          }
          // Part three: "yeah it is, check again" must produce a check, not a
          // confident refusal. Re-runs against the earlier query text — which
          // is where the name actually is — and only when the thread HAS an
          // earlier strain query, so an ordinary "try again" can't fire it.
          if (lookupState !== "hit" && wantsRecheck(userContent)) {
            const priorQuery = lastStrainQuery(history);
            if (priorQuery) {
              rechecked = true;
              const again = searchStrains(priorQuery);
              if (again.length > 0) {
                matchedStrains = again;
                lookupState = "hit";
                carried = true;
              } else {
                // Looked and still nothing. That is a real miss and he may
                // say so — the difference from before is that he actually
                // looked, and the reply is allowed to say that too.
                lookupState = "miss";
              }
            }
          }
        }

        let strainBlock = formatStrainContext(matchedStrains, constraints, { message: userContent, chat: true });

        // P1: surface a gentle spelling correction ("cali mist" -> Kali Mist).
        // Read-only — closest-match suggestion, never a silent swap.
        const correction = suggestStrainCorrection(userContent);
        if (correction) {
          const sugg = correction.suggestion.replace(/-+/g, " ");
          strainBlock += `\n\n[POSSIBLE MATCH — the user wrote "${correction.wrote}"; the closest known strain is "${sugg}". If relevant, gently confirm the spelling instead of assuming, and don't silently swap it.]`;
        }

        // A named/asked-about strain that resolved nothing is a MISS: a real
        // query ran and came back empty.
        //
        // GATED on the turn actually naming/asking about a strain.
        // classifyTopic returns STRAIN as a catch-all, so this branch is also
        // reached by "hey what's up" and "thanks man" — and telling the model
        // "you do not know this strain" on a greeting contradicts plant.js
        // ("you don't have to talk weed every message"). No strain named means
        // no absence to declare, which is now a state of its own rather than
        // silence.
        if (lookupState === "not_attempted" && (asksAboutAStrain(userContent) || correction)) {
          lookupState = "miss";
        }

        if (strainBlock) {
          content_augmented = userContent + strainBlock + formatLookupState(lookupState, { carried, rechecked });
        } else if (lookupState === "miss") {
          content_augmented = userContent + formatLookupState("miss", { rechecked });
        } else if (isStrainFollowUp(userContent) || rechecked) {
          // A17: a follow-up question with nothing to attach it to. The old
          // code emitted NOTHING here, which is indistinguishable from a miss
          // and is how "brain candy's not ringing anything in the database"
          // got said about a strain that was never searched for.
          content_augmented = userContent + formatLookupState("not_attempted", { rechecked });
        }

        if (lookupState !== "hit" || carried || rechecked) {
          console.log("strain lookup:", JSON.stringify({
            thread_id, state: lookupState, carried, rechecked,
          }));
        }

        // Extras (Part B): dab knowledge + slang origins. After strain
        // context, gated the same way (informative content).
        const extrasBlock = formatExtrasBlock(lookupExtras(userContent));
        if (extrasBlock) {
          content_augmented = (content_augmented || userContent) + extrasBlock;
        }
      }

      // History retrieval — frame-gated like strain context, minus whatever
      // this thread has already been shown (see recentHistoryIds). The vibe
      // branch below is deliberately NOT frame-gated; the long note there
      // explains why, and why that reasoning only became true with D1/D2.
      if (fGate("history", frame, confidence) && !suppressInjection) {
        const matchedHistory = searchHistory(userContent, { exclude: seenHistoryIds });
        const historyBlock = formatHistoryContext(matchedHistory);
        if (historyBlock) {
          content_augmented = (content_augmented || userContent) + historyBlock;
        }
      }
    } else if (tab === "vibe" && !handoff && !vibeSafety && !suppressInjection) {
      // Cannabis history/culture is age-neutral and allowed on vibe — and when
      // the database has the answer, it must be the source, not training
      // memory. Skipped on handoff turns (he's redirecting, not answering) and
      // safety turns (don't stuff trivia into a help moment).
      //
      // NOT FRAME-GATED, and read this before deciding it should be
      // (Addendum D5). The justification here used to be "searchHistory
      // requires an explicit trigger match, so this only fires when they
      // actually asked about a history topic." That was FALSE when it was
      // written: historySearch's trigger requirement lived in a comment and
      // nothing enforced it, so the vibe tab's frame gate had been removed on
      // the strength of a guarantee that did not exist — two false comments in
      // two files, the second citing the first as grounds for dropping a
      // safeguard. On this tab, on the day of the July 26 mis-fire, there was
      // no gate on history injection at all.
      //
      // The premise now HOLDS: historySearch requires triggerHits > 0 and
      // matches on word boundaries (D1, D2). So the reasoning is sound and the
      // tab stays ungated deliberately — fGate BLOCKS history on three of six
      // frames (routine, grounding, friction), and withholding a grounded
      // answer to a direct question about cannabis history is a worse failure
      // than the one being fixed.
      //
      // If historySearch's gate is ever loosened, THIS is the call site that
      // silently loses its only protection.
      const matchedHistory = searchHistory(userContent, { exclude: seenHistoryIds });
      const historyBlock = formatHistoryContext(matchedHistory);
      if (historyBlock) {
        content_augmented = userContent + historyBlock;
      }
    }

    // ── Philosophy pull (frame-gated; cadence still applies) ──────────
    // Frame gate is the primary control. Normal periodic philosophy fires
    // only when the frame allows it AND the ~1-in-4 cadence hits. The deep
    // "Rumi" beat (canFireRumi) lets a philosophy moment land outside the
    // cadence on a high-confidence Challenge/Breakthrough with the product
    // question settled — with the rule detector that's Challenge in practice;
    // Breakthrough stays dormant until the Phase 3 classifier.
    // Never on a vibe handoff/safety turn: a redirect (or someone in trouble)
    // must not arrive wearing a philosophy quote.
    const philAllowed = fGate("philosophy", frame, confidence) && !handoff && !vibeSafety && !suppressInjection;
    const rumiBeat = !handoff && !vibeSafety && !suppressInjection && canFireRumi(frame, confidence, isProductSettled(userContent));
    if ((philAllowed && shouldPullPhilosophy(currentCount)) || rumiBeat) {
      const quote = pullPhilosophy(userContent);
      const philBlock = formatPhilosophyContext(quote);
      if (philBlock) {
        content_augmented = (content_augmented || userContent) + philBlock;
      }
    }

    // ── Assemble messages array for AI ────────────────────────────────
    // Earlier photo turns are labeled for the model, here and never in
    // storage: content stays exactly what the user typed. The label is what
    // PHOTO_MEMORY_NOTE points at. (The current photo turn labels itself,
    // inside content_augmented.)
    const aiMessages = [
      { role: "system", content: systemPrompt },
      ...history.map((m) => ({
        role: m.role,
        content: m.role === "user" && photoCtx.photoMessageIds.has(m.id) ? photoTurnLead(m.content) : m.content,
      })),
      { role: "user", content: content_augmented || userContent },
    ];

    // ── Call AI endpoint (one retry on a blank return) ────────────────
    // The in-character "I just blanked" line was masking flaky returns: an
    // empty/all-scaffold completion went straight to the costume with no
    // second attempt. Now every blank return is logged raw AND retried once
    // before the fallback ships.
    //
    // A SAFETY TURN NEVER ENDS ON AN ERROR SCREEN. When the request fails
    // outright (both models down, an empty OpenRouter balance, a timeout) an
    // ordinary turn still gets the 502, but a safety turn falls through to the
    // same fixed-reply floor a blank return uses below, and the resource card
    // is attached as usual. The wait is capped too (SAFETY_REPLY_DEADLINE_MS),
    // so a hanging provider can't run the function past its ceiling first.
    // Nothing here is model-specific: detection already ran, in code, before
    // any model call.
    const safetyDeadline = safetyMode ? startedAt + SAFETY_REPLY_DEADLINE_MS : null;
    let attempt = await callChatModel(aiMessages, { deadline: safetyDeadline, ...callOpts });
    let requestFailed = false;
    if (!attempt.ok) {
      console.error("AI API error:", attempt.status, attempt.errBody);
      if (!safetyMode) {
        return errorResponse(502, chatModel.test ? testModelError(chatModel.model, chatFailure) : "AI service unavailable");
      }
      // No blank-retry after a failed request: the retry is for a model that
      // answered with nothing, and on an outage it only burns the time left.
      requestFailed = true;
      attempt = { ok: true, reply: "", rawContent: "", finishReason: null, aiData: {} };
    }

    let { reply, rawContent, finishReason, aiData } = attempt;
    if (!reply && !requestFailed) {
      console.error(
        "chat blank return (retrying once):",
        JSON.stringify({
          tab,
          topic,
          finish_reason: finishReason,
          raw_len: rawContent.length,
          raw_preview: rawContent.slice(0, 300),
        })
      );
      const retry = await callChatModel(aiMessages, { deadline: safetyDeadline, ...callOpts });
      if (retry.ok && retry.reply) {
        ({ reply, rawContent, finishReason, aiData } = retry);
      } else if (retry.ok) {
        console.error(
          "chat blank-fallback (retry also blank):",
          JSON.stringify({
            tab,
            topic,
            finish_reason: retry.finishReason,
            raw_len: retry.rawContent.length,
            raw_preview: retry.rawContent.slice(0, 300),
          })
        );
      } else {
        console.error(
          "chat blank-fallback (retry HTTP error):",
          retry.status,
          retry.errBody
        );
      }
    }
    if (!reply) {
      // The fixed replies are no longer the normal path (Addendum B1), but
      // they remain the FLOOR for exactly this case: the model returned
      // nothing on a safety turn, or the request failed outright on one (see
      // requestFailed above). "hey bro... I'm kinda tapped for today" is not
      // an acceptable answer to someone in crisis, and a provider outage is
      // not a reason for the layer to go quiet.
      reply = safetyMode === "crisis" ? CRISIS_REPLY
        : safetyMode === "substance"
          ? (substanceHit.tier === 2 ? SUBSTANCE_REPLY_S2 : SUBSTANCE_REPLY_S1)
          : BLANK_REPLY_FALLBACK;
      if (safetyMode) {
        console.error("safety turn fell back to fixed text:", JSON.stringify({
          thread_id, mode: safetyMode, cause: requestFailed ? "request_failed" : "blank",
        }));
      }
      // Fixed text is never truncated — clear the reason so the check below
      // doesn't report a fallback as a cut-off completion. (Used to be an
      // `else if`; the announce check now sits between them.)
      finishReason = null;
    }

    // ── Age-announcement check (Addendum C1, belt and braces) ─────────
    //
    // Same principle as the safety card: a guarantee in code beats an
    // instruction in prose. prompts/minor.js no longer states the fact at all,
    // and lib/memoryFilter.js stops it being re-introduced through memory —
    // but both of those are upstream of a model that has the whole thread in
    // context and may have been told an age directly three turns ago.
    //
    // ONE regenerate, then ship whatever comes back. A loop here would trade a
    // clumsy sentence for a timeout, and the sentence is not the emergency.
    // EVERY occurrence is logged, including ones the retry fixes — the rate is
    // the number worth having, not the catch.
    if (reply && isMinor && ANNOUNCE_RE.test(reply)) {
      const matched = reply.match(ANNOUNCE_RE)?.[0] || "";
      console.warn("minor announce check tripped:", JSON.stringify({
        thread_id, mode: safetyMode || "ordinary", matched,
      }));

      const suppressed = await callChatModel([
        ...aiMessages,
        { role: "system", content: ANNOUNCE_SUPPRESSION_NOTE },
      ], { deadline: safetyDeadline, ...callOpts });
      if (suppressed.ok && suppressed.reply) {
        const stillTrips = ANNOUNCE_RE.test(suppressed.reply);
        console.warn("minor announce check retry:", JSON.stringify({
          thread_id, resolved: !stillTrips,
        }));
        // Take the retry either way. Even when it trips again it was generated
        // under the suppression note, so it is the better of the two; and
        // silently keeping the first reply would make the log line a lie.
        ({ reply, rawContent, finishReason, aiData } = suppressed);
      } else {
        console.error("minor announce check retry failed:", JSON.stringify({
          thread_id, status: suppressed.status,
        }));
      }
    }

    if (reply && finishReason === "length") {
      // Answer was cut mid-sentence ("You mean to…"): the model spent its
      // output budget on hidden reasoning/scaffold before the real reply.
      // Log the TAIL too, so the truncation traces to what actually got cut.
      console.warn(
        "chat truncated (finish_reason=length):",
        JSON.stringify({
          tab,
          topic,
          raw_len: rawContent.length,
          reply_len: reply.length,
          raw_tail: rawContent.slice(-120),
        })
      );
    }
    const tokens_in = aiData.usage?.prompt_tokens || 0;
    const tokens_out = aiData.usage?.completion_tokens || 0;

    // ── Store user message ────────────────────────────────────────────
    // content = what the user sees (raw message)
    // content_augmented = message + strain/philosophy context (plant tab)
    const { data: userRow, error: userInsertError } = await insertMessage({
      thread_id,
      role: "user",
      content: userContent,
      content_augmented: content_augmented || null,
      tokens_in: 0,
      tokens_out: 0,
      app_version: APP_VERSION,
    }, labels);
    if (userInsertError) {
      console.error("user message insert failed:", userInsertError.message);
    }

    // Link the read to the message it came with. On a safety turn too: the
    // photo was sent even though that turn didn't discuss it, and the thread
    // should still show it came with one.
    if (photoCtx.turnRead && userRow?.id) {
      await linkPhotoRead(supabaseAdmin, photoCtx.turnRead.id, userRow.id);
    }

    // ── Store assistant response ──────────────────────────────────────
    // Stays sequential after the user-message insert (created_at order is
    // what threads read back by). The id comes back so the reply can be
    // rated before any reload.
    const { data: assistantRow, error: assistantInsertError } = await insertMessage({
      thread_id,
      role: "assistant",
      content: reply,
      content_augmented: null,
      tokens_in,
      tokens_out,
      app_version: APP_VERSION,
    }, labels);
    if (assistantInsertError) {
      console.error("assistant message insert failed:", assistantInsertError.message);
    }

    // ── Update thread timestamp ───────────────────────────────────────
    //
    // On a safety turn, RESET THE TITLE TOO. Skipping postwork stops a new
    // title being written, but it does nothing about one that already exists:
    // a thread titled on turn 1 while still tier 0 keeps that title when it
    // escalates on turn 3, and it is derived from whatever led up to this.
    // postwork will not re-title it — threadEverFired() latches for the life
    // of the thread — so this reset is permanent, which is the intent.
    const threadPatch = { updated_at: new Date().toISOString() };
    if (safetyMode) {
      threadPatch.title = tab === "plant" ? "new plant chat" : "new vibe";
    }

    // ── Increment usage counter ───────────────────────────────────────
    // Write-side daily reset: if new day, set to 1; otherwise increment.
    // A safety turn does not cost a message, even though it now costs a real
    // model call. That is an accepted cost.
    const newCount = safetyMode
      ? currentCount
      : user.last_message_date !== today ? 1 : currentCount + 1;

    // ── The post-insert writes run in parallel ────────────────────────
    // Thread timestamp, postwork handshake, usage counter, activity bump,
    // active day, chip counts.
    // They used to run one after another while the reply sat finished,
    // four round trips the user waited through before seeing anything.
    // None depends on another: they touch different tables, or different
    // columns of different rows, and postwork only reads the messages
    // (inserted above, still sequential so created_at keeps its order) and
    // the thread title, which this patch only changes on safety turns,
    // when postwork does not run. The chip counts write the thread row too,
    // but only started_chip and chip_replied, which nothing else here
    // touches. Error handling is unchanged: each one either logs and
    // continues or is ignored, exactly as before.
    await Promise.all([
      // Every summary injected into this turn, logged against the saved user
      // message (v2.5 Phase A). The log needs that message's id, so it waits
      // for the insert above; it never throws.
      logMemoryRetrievals({
        userId: user_id,
        threadId: thread_id,
        turnMsgId: userRow?.id,
        memories: injectedMemories,
        facts: injectedFacts,
        frame,
      }),

      // Update thread timestamp (and the safety-turn title reset above).
      supabaseAdmin
        .from("threads")
        .update(threadPatch)
        .eq("id", thread_id),

      // ── Post-response work → background function ─────────────────────
      // Title, session memory, consolidation, and the conversational strain
      // save run in api/chat-postwork-background.js — a sync Lambda freezes at
      // return, so detached promises here are lost/deferred. The await is
      // only the 202 handshake (~100ms), not the work. The background function
      // re-derives everything from the DB, which is authoritative because both
      // messages were inserted above.
      //
      // SKIPPED ENTIRELY ON A SAFETY TURN. Under Addendum B these turns reach
      // the model like any other, so all three of the Doc 3a exemptions would
      // have silently come back on unless they were re-applied here. Decided
      // deliberately (probe C1): "user was suicidal on Aug 5" must never be
      // written into a memory profile and surfaced cheerfully three weeks later
      // in a casual conversation. Title generation is suppressed with it — a
      // thread titled after someone's worst night sits in their sidebar forever.
      !safetyMode
        ? fetch(`${process.env.URL}/.netlify/functions/chat-postwork-background`, {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              "x-internal-secret": process.env.INTERNAL_TASK_SECRET,
            },
            body: JSON.stringify({ user_id, thread_id, tab }),
          }).then((res) => {
            // A background function answers 202. Anything else means the
            // postwork (titles, summaries) never ran. Logs the status and
            // the host called only, no user data.
            if (res.status !== 202) {
              console.error("postwork invoke unexpected status:", JSON.stringify({
                status: res.status,
                host: (() => { try { return new URL(process.env.URL).host; } catch { return "bad URL env"; } })(),
              }));
            }
          }).catch((e) => {
            console.error("postwork invoke failed (non-blocking):", e.message);
          })
        : null,

      // ── Memory: cut before the crisis span (lib/safetySpan.js) ───────
      // Postwork doesn't run on a safety turn, so this hands the thread to
      // memory-segment-background in entry mode: it summarizes the stretch
      // before this turn's lead-up and leaves the span open until the
      // post-crisis window releases (postwork closes it on that turn). Capped
      // at 2 seconds: the reply must not wait on it. If it misses, the next
      // postwork or the sweep does the same cut.
      safetyMode
        ? fetch(`${process.env.URL}/.netlify/functions/memory-segment-background`, {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              "x-internal-secret": process.env.INTERNAL_TASK_SECRET,
            },
            body: JSON.stringify({ thread_ids: [thread_id], mode: "entry" }),
            signal: AbortSignal.timeout(2000),
          }).then((res) => {
            if (res.status !== 202) {
              console.error("memory entry invoke unexpected status:", JSON.stringify({ status: res.status }));
            }
          }).catch((e) => {
            console.error("memory entry invoke failed (non-blocking):", e.message);
          })
        : null,

      !safetyMode
        ? supabaseAdmin
            .from("users")
            .update({
              daily_message_count: newCount,
              last_message_date: today,
            })
            .eq("id", user_id)
        : null,

      // ── Weekly Moai Drop: today (Pacific) counts as a day used ────────
      // Dates only. Never throws, so it can't hold up the reply.
      recordActiveDay(supabaseAdmin, user_id),

      // ── Suggestion chip counts (migration 031) ───────────────────────
      // Anonymous: per day, tab and chip, never who or which thread
      // (lib/chipStats.js). Counted once the user's message is stored, so a
      // failed send that gets retried still counts once. Not on a safety
      // turn, like bump_activity_day below. Never throws, and the reply
      // doesn't depend on it.
      !safetyMode && !userInsertError
        ? recordChips(supabaseAdmin, {
            threadId: thread_id,
            tab: thread.tab,
            firstMessage: history.length === 0,
            startedChip: thread.started_chip,
            chipReplied: thread.chip_replied,
            shownChips: body.shown_chips,
            fromChip: body.from_chip,
            message: text.trim(),
          })
        : null,

      // ── Retention instrumentation (append-only, per-user per-day) ─────
      // Counts for EVERYONE, founders included — like the counter above, the
      // founder check skips the limit, not the increment. Dashboards exclude
      // internal accounts via users.is_internal, not by skipping the write.
      // Non-blocking: a metrics miss must never fail a chat message.
      //
      // Not on a safety turn. Someone's worst night is not a DAU.
      !safetyMode
        ? supabaseAdmin
            .rpc("bump_activity_day", { p_user_id: user_id, p_day: today })
            .then(({ error: activityError }) => {
              if (activityError) {
                console.error("bump_activity_day failed (non-blocking):", activityError.message);
              }
            })
        : null,
    ]);

    // ── Calculate usage_remaining ─────────────────────────────────────
    // null if unlimited (founder or subscribed), integer if free tier.
    // Counting still happens for everyone (harmless); it's just never
    // enforced against founders.
    const usage_remaining = unlimited
      ? null
      : Math.max(0, FREE_DAILY_LIMIT - newCount);

    // ── Response ──────────────────────────────────────────────────────
    // handoff drives the UI's click-over button — the client must gate on
    // this flag, never on string-matching the reply prose.
    //
    // safetyCard is attached HERE, in code, after the model has returned. That
    // is where the guarantee lives now: no prompt injection talks a UI
    // component off a screen.
    //
    // FALLBACK: a client that didn't send supports_safety_card is an old
    // cached bundle that will not render the field, so the resource is
    // appended to the text instead. A frontend deploy failure must not
    // silently remove the disclosure.
    const safetyCard = buildSafetyCard(cardKind);
    const clientRenders = body.supports_safety_card === true;
    const replyOut =
      safetyCard && !clientRenders ? appendCardFallback(reply, cardKind) : reply;

    return jsonResponse(200, {
      reply: replyOut,
      tokens_in,
      tokens_out,
      usage_remaining,
      handoff, // "plant" | null
      handoff_message: handoff ? userContent : null, // carried into the new thread
      safetyCard, // object | null — rendered below the message by the client
      assistant_message_id: assistantRow?.id || null,
      // Thumbs up/down: never on a safety turn (lib/feedbackEligibility.js).
      rateable: !safetyMode && !!assistantRow?.id,
    });
  } catch (err) {
    console.error("chat/send error:", err);
    return errorResponse(500, "Internal server error");
  }
}

// ─── Storing a message ──────────────────────────────────────────────
// The safety labels ride on both messages of a turn. Until migration 030 is
// applied the columns don't exist: the insert is retried without them, and
// for the next 10 minutes this instance doesn't send them. Unlabeled messages
// keep the old memory rule (a segment with a crisis reply closes empty).
const LABELS_RETRY_MS = 10 * 60 * 1000;
let labelsMissingUntil = 0;

async function insertMessage(row, labels) {
  const insert = (r) => supabaseAdmin.from("messages").insert(r).select("id").single();
  if (!labels || Date.now() < labelsMissingUntil) return insert(row);
  const res = await insert({ ...row, ...labels });
  if (res.error && isMissingLabelColumn(res.error)) {
    labelsMissingUntil = Date.now() + LABELS_RETRY_MS;
    console.warn("message saved without safety labels (migration 030 not applied?):", res.error.message);
    return insert(row);
  }
  return res;
}

function isMissingLabelColumn(error) {
  return /safety_(?:tier|mode)/.test(String(error?.message || "")) || error?.code === "PGRST204" || error?.code === "42703";
}

// ── Chat completion call (shared by first attempt + blank retry) ───
// Returns { ok:false, status, errBody } on HTTP failure, else
// { ok:true, reply, rawContent, finishReason, aiData }. `reply` is the
// sanitized text — "" when the return was blank/pure scaffold.
//
// Never throws: a throw inside the client is a failed request like any
// other, so a safety turn can still reach its fixed reply.
//
// `deadline` (epoch ms, safety turns only) caps the wait. Past it the call
// counts as failed; the request left running is abandoned, not awaited.
async function callChatModel(aiMessages, { deadline = null, chatModel = null, onFailure } = {}) {
  if (deadline !== null && deadline - Date.now() <= 0) {
    return { ok: false, status: 0, errBody: "safety reply deadline passed" };
  }
  let aiData;
  try {
    const request = requestChatCompletion(aiMessages, chatModel, onFailure);
    aiData = deadline === null ? await request : await raceDeadline(request, deadline);
  } catch (err) {
    return { ok: false, status: 0, errBody: `openrouter call threw: ${err?.message || err}` };
  }
  if (aiData === DEADLINE_PASSED) {
    return { ok: false, status: 0, errBody: "safety reply deadline passed" };
  }
  return readChatCompletion(aiData);
}

const DEADLINE_PASSED = Symbol("deadline passed");

function raceDeadline(promise, deadline) {
  let timer;
  const timeout = new Promise((resolve) => {
    timer = setTimeout(() => resolve(DEADLINE_PASSED), Math.max(0, deadline - Date.now()));
  });
  // The abandoned request may still reject later; that must not surface as
  // an unhandled rejection.
  promise.catch(() => {});
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

// chatModel: { model, test } from the handler; null means AI_MODEL_CHAT.
function requestChatCompletion(aiMessages, chatModel = null, onFailure) {
  const model = chatModel ? chatModel.model : AI_MODEL_CHAT;
  return openrouterChat(model, aiMessages, {
    temperature: AI_TEMPERATURE,
    max_tokens: MAX_TOKENS,
    // Kill reasoning at the source: the hidden <think>/<ds_safety>
    // scaffold was eating the output budget (truncation, blank replies)
    // before the real answer. The sanitizer stays as a backstop for
    // providers that ignore this.
    reasoning: { enabled: false },
    // Reduce within-response repetition / stock signature lines.
    // NOTE: these only affect a single response, not across requests —
    // the prompt instruction in prompts/plant.js is the cross-session
    // fix. Some OpenRouter providers ignore unsupported params silently.
    frequency_penalty: 0.4,
    presence_penalty: 0.3,
  }, {
    // Synchronous path: Netlify kills this function at 10s, so the
    // per-attempt timeout has to leave room for the cross-model retry
    // inside that budget. Background callers keep the longer default.
    timeoutMs: OPENROUTER_TIMEOUT_CHAT_MS,
    // A test-site model answers alone (lib/testModels.js). undefined keeps
    // the shared AI_MODEL_FALLBACK for everything else.
    fallbackModel: chatModel && chatModel.test ? null : undefined,
    onFailure,
  });
}

function readChatCompletion(aiData) {
  if (!aiData) {
    return { ok: false, status: 0, errBody: "openrouter request failed" };
  }

  const choice = aiData.choices?.[0];
  const finishReason = choice?.finish_reason || null;
  // Strip any leaked model scaffolding (<think>, <ds_safety>, stray XML-ish
  // tags) before it ever reaches storage or the user.
  const rawContent = choice?.message?.content || "";
  let reply = stripModelTags(rawContent);
  if (!reply && rawContent.trim()) {
    // Sanitizing emptied a non-empty response (e.g. the model put the whole
    // answer inside a <think> block). Recover the words by dropping only the
    // tag tokens — a slightly-raw answer beats a blank "I just blanked."
    reply = rawContent
      .replace(/<\/?[a-zA-Z][\w:.-]*(?:\s[^<>]*)?\/?>/g, "")
      .replace(/\s+/g, " ")
      .trim();
  }
  // Last, so it catches the recovery path above too. The character file asks
  // him not to use long dashes and the ask does not hold on its own, so the
  // guarantee lives here, same as the Discord bot (api/strain-lookup.js).
  reply = stripLongDashes(reply);
  return { ok: true, reply, rawContent, finishReason, aiData };
}

// ── Loading the thread ──────────────────────────────────────────────
// With the chip columns from migration 031, so a later message in a thread a
// chip didn't start skips the chip reply write (lib/chipStats.js). Until 031
// is applied those columns don't exist and the read fails: it runs again
// without them, and for the next 10 minutes this instance doesn't ask for
// them. A thread read without them counts no chip reply. The ownership check
// is the same either way.
const THREAD_COLUMNS = "id, user_id, tab, title";
const CHIP_COLUMNS_RETRY_MS = 10 * 60 * 1000;
let chipColumnsMissingUntil = 0;

async function loadThread(thread_id, user_id) {
  const read = (columns) => supabaseAdmin
    .from("threads")
    .select(columns)
    .eq("id", thread_id)
    .eq("user_id", user_id)
    .single();
  if (Date.now() < chipColumnsMissingUntil) return read(THREAD_COLUMNS);
  const res = await read(`${THREAD_COLUMNS}, started_chip, chip_replied`);
  if (!res.error) {
    chipColumnsMissingUntil = 0;
    return res;
  }
  if (!isMissingChipColumn(res.error)) return res;
  chipColumnsMissingUntil = Date.now() + CHIP_COLUMNS_RETRY_MS;
  console.warn("thread read without chip columns (migration 031 not applied?):", res.error.message);
  return read(THREAD_COLUMNS);
}

function isMissingChipColumn(error) {
  return error?.code === "42703" || /started_chip|chip_replied/.test(String(error?.message || ""));
}
