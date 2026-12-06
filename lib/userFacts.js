// lib/userFacts.js
// StoneHead — user facts (memory 2.5, Phase B)
//
// One current value per (user, fact_key) in user_facts (migrations 026, 027).
// A new value replaces the old one through upsert_fact(), and the old row is
// kept as history. Written by the segment writer (lib/segmentMemory.js) and
// the nightly dream pass (lib/dreamMemory.js); read into every ordinary chat
// turn as the facts block.
//
// The rules a fact must pass, here so every writer applies the same ones:
//   - a key from the fixed starter list (handoff v2, section 7), so "replace
//     the old value" works: grow.*, pets.<name>, work.schedule, pref.*,
//     name.preferred, location.state, other.* (at most 10 current)
//   - location: a US state only, nothing more precise (Mike's default)
//   - the exclusion filter, on write and again on read (fails closed)
// "Nothing about other people unless the user explicitly asks" is a rule for
// the model (FACT_RULES below): only a model can tell a request from a mention.

import { supabaseAdmin } from "./supabase.js";
import { memoryExclusionReasons, memoryLeakReasons } from "./memoryFilter.js";
import { stripModelTags } from "./sanitize.js";

export const FACTS_INJECT_LIMIT = 15;   // lines in the facts block
const FACTS_FETCH_LIMIT = 60;           // current facts read per turn (pinned/explicit first, then newest)
export const OTHER_FACTS_CAP = 10;      // other.* keys per user
export const FACT_VALUE_MAX = 160;      // values are rewritten tighter, never appended to (the column allows 300)

const FIXED_KEYS = new Set([
  "grow.setup", "grow.medium", "grow.method", "grow.stage", "grow.current_problem", "grow.experience", "grow.plants",
  "work.schedule",
  "pref.method", "pref.effects", "pref.flavor", "pref.media",
  "name.preferred",
  "location.state",
]);
const OPEN_FAMILIES = new Set(["pets", "other"]); // pets.<name>, other.<slug>

const US_STATES = [
  "alabama", "alaska", "arizona", "arkansas", "california", "colorado", "connecticut", "delaware",
  "florida", "georgia", "hawaii", "idaho", "illinois", "indiana", "iowa", "kansas", "kentucky",
  "louisiana", "maine", "maryland", "massachusetts", "michigan", "minnesota", "mississippi",
  "missouri", "montana", "nebraska", "nevada", "new hampshire", "new jersey", "new mexico",
  "new york", "north carolina", "north dakota", "ohio", "oklahoma", "oregon", "pennsylvania",
  "rhode island", "south carolina", "south dakota", "tennessee", "texas", "utah", "vermont",
  "virginia", "washington", "west virginia", "wisconsin", "wyoming", "district of columbia",
];

/** The fact rules, for the model prompts that extract facts. */
export const FACT_RULES =
  "Fact keys (use exactly these; anything else is thrown away):\n" +
  "- grow.setup (space, tent, lights), grow.medium (soil, coco, hydro), grow.method (how they grow: " +
  "LST, SCROG, autos vs photos), grow.stage, grow.current_problem, grow.experience\n" +
  "- grow.plants: the plants themselves, by strain and by any names they gave them " +
  "(e.g. 'Mother plant is a Blue Dream they named Grandma Stone'). A plant's name is never grow.method.\n" +
  "- pets.<name> (lowercase name, e.g. pets.duke): kind of animal and anything they said about it\n" +
  "- work.schedule\n" +
  "- pref.method, pref.effects, pref.flavor (how they like to consume, effects they want, and the " +
  "taste of cannabis or food only)\n" +
  "- pref.media: movies, shows, music, games, books they like (e.g. 'Into horror movies, especially " +
  "80s slashers'). Taste in media is never pref.flavor.\n" +
  "- name.preferred (what they like to be called)\n" +
  "- location.state: ONLY a US state name, ONLY if they volunteered it. Never a city, address or anything more precise.\n" +
  "- other.<short_slug>: anything else about them worth keeping (at most a few)\n" +
  "Facts are about the user. Nothing about other people (friends, family, partners) unless the " +
  "user explicitly asked you to remember it; then use other.<slug>.\n" +
  "- pref.method is how they consume cannabis (joints, vape, edibles). Job or career wishes are other.<slug>.\n" +
  "Facts are only durable things the person said about themselves. Never StoneHead's advice, steps " +
  "he gave, next steps, pending checks or to-dos, and never StoneHead's guesses or inferences " +
  "(\"likely\", \"probably\", \"seems\"). Those are not facts about them.\n" +
  "Each value is one short plain sentence or phrase, UNDER 160 CHARACTERS, with the specifics: " +
  "names, numbers, strains, gear, dates. Never relative time (\"this morning\", \"yesterday\", " +
  "\"next month\"): write the date, worked out from when it was said (\"died Dec 6, 2026\", " +
  "\"moving to a 4x4 around Jan 2027\"). When a fact changes, rewrite the whole value tighter, " +
  "keeping what is still true and important; never tack the new detail onto the old value.";

/**
 * Normalize a proposed key, or null if it isn't one of the allowed keys.
 * "Pets.Duke" -> "pets.duke"; "pets.Big Bud" -> "pets.big_bud"; "grow.lights" -> null.
 */
export function normalizeFactKey(raw) {
  const k = String(raw || "").trim().toLowerCase()
    .replace(/\s+/g, "_").replace(/[^a-z0-9_.]/g, "").replace(/\.{2,}/g, ".").replace(/^\.|\.$/g, "");
  if (!/^[a-z][a-z0-9_]*(\.[a-z0-9_]+)+$/.test(k)) return null;
  if (FIXED_KEYS.has(k)) return k;
  const [family, ...rest] = k.split(".");
  if (OPEN_FAMILIES.has(family) && rest.length === 1 && rest[0].length >= 1 && rest[0].length <= 40) return k;
  return null;
}

/** A state name from a location value, or null. Anything more precise is refused. */
function stateOnly(value) {
  const v = value.toLowerCase().replace(/[.,!]/g, " ").replace(/\s+/g, " ").trim();
  return US_STATES.includes(v) ? v.replace(/\b\w/g, (c) => c.toUpperCase()) : null;
}

// A clause that is StoneHead's advice, a next step, or his guess, not something
// they said (Dec 6 dream run: "drying and reset steps given, blink code check
// pending", "partly open curtain likely shifts airflow").
const ADVICE_CLAUSE = new RegExp(
  "\\b(" + [
    "(steps?|tips?|advice|instructions?|suggestions?) (were |was )?(given|offered|shared|provided)",
    "(was|were|got) (given|advised|told|suggested|recommended)",
    "advised", "suggested", "recommended", "told to", "should", "needs? to check",
    "pending", "next steps?", "to-?dos?", "follow[- ]up", "still to (check|do|try)",
    "likely", "probably", "seems?", "appears? to", "might", "could be", "stonehead",
  ].join("|") + ")\\b", "i");

/** Split a value into clauses (on ; and sentence ends). */
export function clauses(value) {
  return String(value).split(/;\s*|(?<=[.!?])\s+/).map((c) => c.replace(/[.;,\s]+$/, "").trim()).filter(Boolean);
}

/** The value without StoneHead's advice, next steps and guesses; "" if nothing else is left. */
export function stripAdviceClauses(value) {
  return clauses(value).filter((c) => !ADVICE_CLAUSE.test(c)).join("; ");
}

/**
 * Fit a value under FACT_VALUE_MAX: whole clauses from the front while they
 * fit, else the first clause cut at a word. Never a cut-off word.
 */
export function fitFactValue(value, max = FACT_VALUE_MAX) {
  const v = String(value).trim();
  if (v.length <= max) return v;
  let out = "";
  for (const c of clauses(v)) {
    const next = out ? `${out}; ${c}` : c;
    if (next.length > max) break;
    out = next;
  }
  if (out) return out;
  const cut = v.slice(0, max + 1);
  return cut.slice(0, cut.lastIndexOf(" ") > 0 ? cut.lastIndexOf(" ") : max)
    .replace(/[\s,;:]+(and|or|but|with|to|of|the|a|an|due)?$/i, "").trim();
}

// ─── Absolute dates ─────────────────────────────────────────────────
// A fact never holds relative time. Dec 6: the segment writer kept "Tyson, their
// boxer, died this morning", and a later thread heard "this morning" again.
// "this morning" / "yesterday" / "next month" become dates, worked out from
// when it was said (the segment's end time): "died Dec 6, 2026", "moving to a
// 4x4 around Jan 2027". The calendar day is Pacific, as for the giveaway day
// (lib/bot.js): no per-user time zone is stored.
export const FACT_DATE_TZ = "America/Los_Angeles";
const MON = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const WEEKDAYS = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"];
const COUNT = "\\d+|an?|one|two|three|four|five|six|seven|eight|nine|ten|a few|a couple(?: of)?|couple(?: of)?";
const COUNT_WORDS = { a: 1, an: 1, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10 };
const PREP = "(?:(in|since|by|until|from|during|before|after|around|as of) )?";

/** The local calendar day of an instant, as a UTC-midnight Date; null if not a date. */
export function localDay(at) {
  const d = at instanceof Date ? at : new Date(at);
  if (!at || Number.isNaN(d.getTime())) return null;
  const s = new Intl.DateTimeFormat("en-CA", {
    timeZone: FACT_DATE_TZ, year: "numeric", month: "2-digit", day: "2-digit",
  }).format(d);
  const [y, m, dd] = s.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, dd));
}
const addDays = (d, n) => new Date(d.getTime() + n * 86400000);
const addMonths = (d, n) => new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + n, 1));
export const fmtDay = (d) => `${MON[d.getUTCMonth()]} ${d.getUTCDate()}, ${d.getUTCFullYear()}`;
export const fmtMonth = (d) => `${MON[d.getUTCMonth()]} ${d.getUTCFullYear()}`;
function countOf(word) {
  const w = word.toLowerCase().replace(/ of$/, "");
  if (/^\d+$/.test(w)) return Number(w);
  if (w === "a few") return 3;
  if (w === "a couple" || w === "couple") return 2;
  return COUNT_WORDS[w] || null;
}
/** A date `n` units from `base` (n < 0: ago), worded at the precision the unit has. */
function spanFrom(base, n, unit) {
  const u = unit.toLowerCase().replace(/s$/, "");
  if (u === "day") return fmtDay(addDays(base, n));
  if (u === "week") return fmtDay(addDays(base, 7 * n));
  if (u === "month") return fmtMonth(addMonths(base, n));
  return String(base.getUTCFullYear() + n);
}

// Each: [pattern, (base, match groups) => replacement]. Order matters: longer phrases first.
const RELATIVE_RULES = [
  [new RegExp(`\\b(?:(?:earlier|later) )?(?:this (?:morning|afternoon|evening)|today|tonight)\\b`, "gi"),
    (b) => fmtDay(b)],
  [/\b(?:yesterday(?: (?:morning|afternoon|evening))?|last night|the night before)\b/gi,
    (b) => fmtDay(addDays(b, -1))],
  [/\b(?:the day after tomorrow)\b/gi, (b) => fmtDay(addDays(b, 2))],
  [/\b(?:the day before yesterday)\b/gi, (b) => fmtDay(addDays(b, -2))],
  [/\btomorrow(?: (?:morning|afternoon|evening|night))?\b/gi, (b) => fmtDay(addDays(b, 1))],
  [new RegExp(`\\b(${COUNT}) (days?|weeks?|months?|years?) ago\\b`, "gi"),
    (b, [, n, unit]) => { const k = countOf(n); return k ? `around ${spanFrom(b, -k, unit)}` : null; }],
  [new RegExp(`\\bin (?:about |around )?(${COUNT}) (days?|weeks?|months?|years?)\\b`, "gi"),
    (b, [, n, unit]) => { const k = countOf(n); return k ? `around ${spanFrom(b, k, unit)}` : null; }],
  [new RegExp(`\\b(last|next|this (?:past|coming)|this) (${WEEKDAYS.join("|")})\\b`, "gi"),
    (b, [, which, day]) => {
      const want = WEEKDAYS.indexOf(day.toLowerCase());
      const dow = b.getUTCDay();
      const w = which.toLowerCase();
      let delta;
      if (w === "last" || w === "this past") delta = -(((dow - want) + 7) % 7 || 7);
      else if (w === "next" || w === "this coming") delta = ((want - dow) + 7) % 7 || 7;
      else delta = ((want - dow) + 7) % 7; // "this Friday": the coming one, or today
      return fmtDay(addDays(b, delta));
    }],
  [new RegExp(`\\b${PREP}(this|next|last) weekend\\b`, "gi"),
    (b, [, prep, which]) => {
      const dow = b.getUTCDay();
      let sat = addDays(b, dow === 0 ? -1 : 6 - dow); // this weekend's Saturday
      if (which.toLowerCase() === "next") sat = addDays(sat, 7);
      if (which.toLowerCase() === "last") sat = addDays(sat, -7);
      return `${prep || "the weekend of"} ${fmtDay(sat)}`;
    }],
  [new RegExp(`\\b${PREP}(this|next|last) week\\b`, "gi"),
    (b, [, prep, which]) => {
      const w = which.toLowerCase();
      const d = addDays(b, w === "next" ? 7 : w === "last" ? -7 : 0);
      return `${prep || "the week of"} ${fmtDay(d)}`;
    }],
  [new RegExp(`\\b${PREP}(this|next|last) month\\b`, "gi"),
    (b, [, prep, which]) => {
      const w = which.toLowerCase();
      const d = addMonths(b, w === "next" ? 1 : w === "last" ? -1 : 0);
      return `${prep || (w === "next" ? "around" : "in")} ${fmtMonth(d)}`;
    }],
  [new RegExp(`\\b${PREP}(this|next|last) year\\b`, "gi"),
    (b, [, prep, which]) => {
      const w = which.toLowerCase();
      const y = b.getUTCFullYear() + (w === "next" ? 1 : w === "last" ? -1 : 0);
      return `${prep || "in"} ${y}`;
    }],
];

/** Relative time a value still holds after conversion. */
const RELATIVE_LEFT = new RegExp(
  "\\b(today|tonight|yesterday|tomorrow|this (morning|afternoon|evening|week|weekend|month|year)|" +
  "last (night|week|weekend|month|year)|next (week|weekend|month|year)|" +
  "[a-z0-9]+ (days?|weeks?|months?|years?) ago|in (a few|a couple|several|some|[a-z0-9]+) (days|weeks|months|years))\\b", "i");

export function hasRelativeTime(value) {
  return RELATIVE_LEFT.test(String(value ?? ""));
}

/**
 * The value with relative time turned into dates, worked out from `refDate`
 * (when it was said). Unchanged if there's no relative time, or no refDate.
 */
export function absoluteTime(value, refDate) {
  const base = localDay(refDate);
  let v = String(value ?? "");
  if (!base) return v;
  for (const [re, fn] of RELATIVE_RULES) {
    v = v.replace(re, (...args) => {
      const groups = args.slice(0, args.findIndex((a) => typeof a === "number"));
      const out = fn(base, groups);
      return out == null ? groups[0] : out;
    });
  }
  return v.replace(/[ \t]{2,}/g, " ").trim();
}

/**
 * Check one proposed fact. Returns { key, value } ready to write, or
 * { refused: reason } (never the value itself, so it can be logged).
 * opts.refDate: when it was said, for turning relative time into dates.
 */
export function checkFact(rawKey, rawValue, { refDate = null } = {}) {
  const key = normalizeFactKey(rawKey);
  if (!key) return { refused: "key" };
  let value = stripModelTags(String(rawValue ?? "")).replace(/\s+/g, " ").trim();
  if (!value) return { refused: "empty" };
  // Only what they said: StoneHead's advice and guesses come out of the value.
  value = stripAdviceClauses(value);
  if (!value) return { refused: "advice_only" };
  // Dates, never "this morning": from when it was said.
  value = absoluteTime(value, refDate);
  if (hasRelativeTime(value)) return { refused: "relative_time" };
  value = fitFactValue(value);
  if (key === "location.state") {
    const state = stateOnly(value);
    if (!state) return { refused: "location" };
    value = state;
  }
  const reasons = [...memoryExclusionReasons(value), ...memoryLeakReasons(value)];
  if (reasons.length > 0) return { refused: `filter:${reasons.join(",")}` };
  return { key, value };
}

/**
 * The user's current facts, pinned and explicit first, then most recently
 * said. The exclusion filter runs again here, on read. Never throws.
 */
export async function fetchUserFacts(userId) {
  if (!userId) return [];
  try {
    const { data, error } = await supabaseAdmin
      .from("user_facts")
      .select("id, fact_key, value, pinned, explicit, said_at, source")
      .eq("user_id", userId)
      .is("superseded_at", null)
      .order("pinned", { ascending: false })
      .order("explicit", { ascending: false })
      .order("said_at", { ascending: false })
      .limit(FACTS_FETCH_LIMIT);
    if (error) {
      console.warn("fetchUserFacts error:", error.message);
      return [];
    }
    return orderFacts(data || []);
  } catch (e) {
    console.warn("fetchUserFacts error:", e.message);
    return [];
  }
}

/** pinned, then explicit, then most recently said; the order the block prints. */
export function orderFacts(facts) {
  const rank = (f) => (f.pinned ? 0 : f.explicit ? 1 : 2);
  return [...facts].sort((a, b) =>
    rank(a) - rank(b) || new Date(b.said_at || 0).getTime() - new Date(a.said_at || 0).getTime());
}

/**
 * The facts that go into this turn: clean on read, ordered, capped.
 * Safety mode: none (the one-memory rule of Addendum C5 holds; same as pins).
 */
export function selectFacts(facts, { safetyMode = false, limit = FACTS_INJECT_LIMIT } = {}) {
  if (safetyMode) return [];
  const out = [];
  for (const f of orderFacts(facts || [])) {
    if (!f || !f.value || !f.fact_key) continue;
    const reasons = [...memoryExclusionReasons(f.value), ...memoryLeakReasons(f.value)];
    if (reasons.length > 0) {
      console.warn("fact left out of chat by exclusion filter:", JSON.stringify({ reasons, id: f.id || null }));
      continue;
    }
    // Rows written before relative time was turned into dates (Dec 6: "died
    // this morning") read as dates, from when they were said.
    out.push(f.said_at && hasRelativeTime(f.value) ? { ...f, value: absoluteTime(f.value, f.said_at) } : f);
    if (out.length >= limit) break;
  }
  return out;
}

const LABELS = {
  "grow.setup": "Grow setup", "grow.medium": "Grow medium", "grow.method": "Grow method",
  "grow.stage": "Grow stage", "grow.current_problem": "Current grow problem",
  "grow.experience": "Grow experience", "grow.plants": "Plants", "work.schedule": "Work schedule",
  "pref.method": "Likes to consume", "pref.effects": "Effects they like", "pref.flavor": "Flavors they like", "pref.media": "Movies, music and shows they like",
  "name.preferred": "Goes by", "location.state": "State",
};

function labelFor(key) {
  if (LABELS[key]) return LABELS[key];
  const [family, rest] = key.split(".");
  const name = (rest || "").replace(/_/g, " ");
  if (family === "pets") return `Pet ${name.replace(/\b\w/g, (c) => c.toUpperCase())}`;
  return name ? name.charAt(0).toUpperCase() + name.slice(1) : key;
}

/** The facts block for the system prompt, or "" when there are none. */
export function formatFactsBlock(facts, { now = new Date() } = {}) {
  if (!facts || facts.length === 0) return "";
  const lines = facts.map((f) => `- ${labelFor(f.fact_key)}: ${f.value}`);
  const today = localDay(now);
  // Today's date, so "died Dec 6, 2026" reads as this morning or as last month.
  const dated = today ? ` Today is ${fmtDay(today)}.` : "";
  return "\n\n[WHAT YOU KNOW ABOUT THEM — facts from past chats; use them when they fit, don't recite them." +
    `${dated}]\n` + lines.join("\n");
}

/**
 * Write checked facts through upsert_fact. Enforces the other.* cap against
 * what's already current. Returns { written: [{key, id}], refused: [reason] }.
 * Never throws.
 *
 * @param {object} args
 * @param {string} args.userId
 * @param {Array<{key:string,value:string}>} args.facts - raw proposals
 * @param {string} [args.threadId]   - where it was said
 * @param {string} [args.source]     - chat | dream | backfill
 * @param {string} [args.saidAt]     - ISO time it was said
 * @param {string} [args.refDate]    - what relative time in a value counts from (default saidAt)
 * @param {string} [args.runId]      - dream run id
 * @param {Array}  [args.current]    - current facts, if the caller already has them
 */
export async function writeFacts({ userId, facts, threadId = null, source = "chat", saidAt = null, refDate = null, runId = null, current = null }) {
  const written = [];
  const refused = [];
  try {
    if (!userId || !Array.isArray(facts) || facts.length === 0) return { written, refused };
    let have = current;
    if (!have) {
      const { data } = await supabaseAdmin
        .from("user_facts").select("fact_key").eq("user_id", userId).is("superseded_at", null);
      have = data || [];
    }
    const otherKeys = new Set(have.map((f) => f.fact_key).filter((k) => k.startsWith("other.")));

    for (const raw of facts) {
      const checked = checkFact(raw?.key, raw?.value, { refDate: refDate || saidAt });
      if (checked.refused) { refused.push(checked.refused); continue; }
      const { key, value } = checked;
      if (key.startsWith("other.") && !otherKeys.has(key)) {
        if (otherKeys.size >= OTHER_FACTS_CAP) { refused.push("other_cap"); continue; }
        otherKeys.add(key);
      }
      const { data, error } = await supabaseAdmin.rpc("upsert_fact", {
        p_user: userId,
        p_key: key,
        p_value: value,
        p_explicit: false,
        p_thread: threadId,
        p_source: source,
        p_said_at: saidAt,
        p_run: runId,
      });
      if (error) { console.warn("upsert_fact error:", error.message); refused.push("db"); continue; }
      if (data) written.push({ key, id: data });
      else refused.push("locked");
    }
  } catch (e) {
    console.warn("writeFacts error:", e.message);
  }
  if (refused.length) console.warn("facts refused:", JSON.stringify({ source, refused }));
  return { written, refused };
}
