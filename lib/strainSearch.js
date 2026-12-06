// lib/strainSearch.js
// Server-side keyword matching against cannabis_strains_2351.json
// Normalizes capital keys (Strain, Type, etc.) to snake_case on load
// Handles null/empty effects, flavors, descriptions (~4% of records)
//
// DATA FILE: Expects cannabis_strains_2351.json at ../data/strains.json
// relative to this file. During project setup, copy the dev kit's
// cannabis_strains_2351.json to data/strains.json.

import { loadDataFile } from "./dataFile.js";

let strainCache = null;

/**
 * Load and normalize strain data. Cached after first load.
 * Source keys: Strain, Type, Rating, Effects, Flavor, Description
 * Normalized: strain_name, strain_type, rating, effects, flavor, description
 */
function loadStrains() {
  if (strainCache) return strainCache;

  const raw = loadDataFile("strains.json");

  strainCache = raw.map((s) => {
    const strain_name = String(s.Strain || "").trim();
    return {
      strain_name,
      strain_type: (s.Type || "").toLowerCase().trim(),
      rating: s.Rating || 0,
      effects: normalizeList(s.Effects),
      flavor: normalizeList(s.Flavor),
      description: s.Description && s.Description !== "None" ? s.Description.trim() : "",
      // Whole-word tokens of the name, for word-boundary matching (A2):
      // prevents "Goo" from matching inside "good".
      _nameTokens: strain_name.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean),
    };
  });

  return strainCache;
}

/** True if `needle` tokens appear as a consecutive run inside `hay` tokens. */
function hasConsecutive(hay, needle) {
  if (needle.length === 0 || needle.length > hay.length) return false;
  for (let i = 0; i + needle.length <= hay.length; i++) {
    let ok = true;
    for (let j = 0; j < needle.length; j++) {
      if (hay[i + j] !== needle[j]) { ok = false; break; }
    }
    if (ok) return true;
  }
  return false;
}

/**
 * Whole-word containment: does `phrase` appear in `text` on word boundaries
 * (not as a substring inside another word)? Shared by strain matching (A2)
 * and the extras lookup (Part B).
 *
 * Two passes:
 *
 *   1. TOKEN PASS — the original behavior. Consecutive whole-token run.
 *      Keeps "Goo" from matching inside "good".
 *
 *   2. JOINED PASS — separators removed from both sides, then a substring
 *      test anchored to token boundaries in the haystack. This is what
 *      catches a space inserted inside a compound word, in either direction:
 *      "Long Bottom Leaf" → longbottomleaf matches "Longbottom-Leaf", and
 *      "Chemssister" matches "Chems-Sister".
 *
 * The joined pass runs ONLY when the token pass misses, so it can add
 * matches but never remove one. Anchoring to token boundaries is what
 * keeps it from reintroducing the substring bug the token pass exists to
 * prevent — see the JOINED_MIN_LEN guard below.
 */
export function containsWholeWord(text, phrase) {
  const hay    = tokenize(text);
  const needle = tokenize(phrase);

  if (hasConsecutive(hay, needle)) return true;

  return joinedMatch(hay, needle);
}

/** Shared tokenizer — was inlined in two places, now one definition. */
function tokenize(s) {
  return String(s || "").toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
}

/**
 * Below this length, a joined needle is too collision-prone to trust.
 * "Goo" joined is "goo", which appears inside plenty of ordinary words;
 * the token pass already handles short names correctly, so the joined
 * pass simply declines them.
 */
const JOINED_MIN_LEN = 6;

/**
 * Separator-insensitive match. Both sides are joined into a single run of
 * alphanumerics, then we check whether the needle appears in the haystack
 * starting at a token boundary and ending at one.
 *
 * Anchoring matters. A naive `hayJoined.includes(needleJoined)` would match
 * "Chems Sister" inside "biochemssisterhood" — exactly the class of false
 * positive the whole-word rule was written to stop. By tracking where each
 * token starts and ends within the joined haystack we can require that a
 * hit begins where a token begins and ends where a token ends.
 */
function joinedMatch(hay, needle) {
  const needleJoined = needle.join("");
  if (needleJoined.length < JOINED_MIN_LEN) return false;

  // Offsets of each token's start (and end) within the joined haystack.
  const starts = [];
  const ends = new Set();
  let acc = 0;
  for (const t of hay) {
    starts.push(acc);
    acc += t.length;
    ends.add(acc);
  }
  const hayJoined = hay.join("");

  for (const start of starts) {
    if (hayJoined.startsWith(needleJoined, start)) {
      if (ends.has(start + needleJoined.length)) return true;
    }
  }
  return false;
}

/**
 * Normalize a comma-separated string to a lowercase array.
 * Handles null, "None", empty strings.
 */
function normalizeList(val) {
  if (!val || val === "None") return [];
  return val
    .split(",")
    .map((item) => item.trim().toLowerCase())
    .filter(Boolean);
}

// ─── Constraint / negation parsing (P0) ─────────────────────────────
const NEGATION_CUES = new Set([
  "no", "not", "non", "none", "without", "avoid", "avoiding", "avoids", "never",
  "skip", "except", "hate", "hates", "dislike", "dislikes", "nothing", "cant",
  "dont", "doesnt", "isnt", "arent", "aint", // contractions arrive de-punctuated
]);
const TYPE_WORDS = new Set(["indica", "sativa", "hybrid"]);

/**
 * Parse stated exclusions from a message. Clause-scoped so a negation in one
 * clause does not poison positive words in another ("no medical—just creative"
 * must keep "creative" positive).
 * @returns {{ excludedTypes: Set<string>, negatedTerms: Set<string> }}
 */
export function parseConstraints(message) {
  const excludedTypes = new Set();
  const negatedTerms = new Set();

  // Strip apostrophes first so "don't" → "dont" matches the cue set.
  const lower = String(message || "").toLowerCase().replace(/['’]/g, "");

  // Clause boundaries: punctuation incl. em/en dashes + coordinating
  // conjunctions. Em-dash split keeps "creative" out of a "no medical" clause.
  const clauses = lower.split(/[.,;:!?\n]+|—|–|\s-\s|\b(?:and|but|so|because|however|though|just)\b/);

  for (const clause of clauses) {
    const toks = clause.split(/[^a-z0-9]+/).filter(Boolean);
    const hasNeg = toks.some((t) => NEGATION_CUES.has(t)) || /\bno go\b/.test(clause);
    if (!hasNeg) continue;
    for (const t of toks) {
      if (TYPE_WORDS.has(t)) excludedTypes.add(t);
      negatedTerms.add(t); // benign filler is harmless; only type/effect words matter downstream
    }
  }
  return { excludedTypes, negatedTerms };
}

// ─── Fuzzy name matching (P1) ───────────────────────────────────────
/** Levenshtein distance with early exit once the best row min exceeds `max`. */
function lev(a, b, max = Infinity) {
  const la = a.length, lb = b.length;
  if (Math.abs(la - lb) > max) return max + 1;
  // Two rows, allocated once and swapped, instead of a fresh array per row.
  let prev = new Array(lb + 1);
  let cur = new Array(lb + 1);
  for (let j = 0; j <= lb; j++) prev[j] = j;
  for (let i = 1; i <= la; i++) {
    cur[0] = i;
    let rowMin = i;
    for (let j = 1; j <= lb; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      const v = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + cost);
      cur[j] = v;
      if (v < rowMin) rowMin = v;
    }
    if (rowMin > max) return max + 1;
    const t = prev; prev = cur; cur = t;
  }
  return prev[lb];
}

/**
 * Ordinary English words that must never FUZZY-match a strain name token.
 *
 * "have you heard of brain candy" was returning Urkle-Train-Haze and
 * Ghost-Train-Haze ranked above Brain-Candy, because `have` is one edit from
 * `haze` and both clear the 4-character bar. Every "have you heard of X"
 * question in the app — which is most of them — was dragging in three Haze
 * strains, and Addendum C2's own example is the case where it decided the
 * answer.
 *
 * This blocks the FUZZY path only. An exact token still matches: "purple haze"
 * finds Purple Haze, and a genuine typo like "drem" still finds Blue Dream,
 * because neither of those is a word somebody was using for its own sake.
 */
const NO_FUZZ_WORDS = new Set([
  "have", "haven", "having", "heard", "hear", "here", "there", "their", "these",
  "those", "that", "this", "them", "then", "than", "they", "when", "what",
  "with", "will", "well", "were", "want", "wanna", "your", "youre", "know",
  "like", "just", "some", "more", "most", "much", "make", "made", "take",
  "tell", "told", "need", "does", "done", "dont", "cant", "wont", "come",
  "came", "give", "gave", "good", "best", "back", "been", "before", "about",
  "also", "even", "ever", "every", "into", "over", "only", "same", "such",
  "sure", "thing", "think", "time", "tried", "true", "very", "wait", "hard",
  "help", "keep", "kind", "last", "look", "lots", "many", "mean", "night",
  "nice", "real", "right", "said", "says", "shit", "show", "side", "since",
  "stuff", "thanks", "trying", "used", "using", "week", "went", "were",
  "where", "which", "while", "work", "year",
]);

/** A message token "is" a name token if exact, or within edit-distance 1 (len ≥ 4). */
function nameTokenMatch(msgTok, nameTok) {
  if (msgTok === nameTok) return true;
  if (NO_FUZZ_WORDS.has(msgTok)) return false;
  if (nameTok.length >= 4 && msgTok.length >= 4 && lev(msgTok, nameTok, 1) <= 1) return true;
  return false;
}

/**
 * Does `nameTokens` appear as a consecutive run in `hayTokens`, allowing at
 * most ONE fuzzy substitution? Returns the number of fuzzy subs used (0 =
 * exact), or -1 if no match. ("cali mist" → "kali mist" matches with 1.)
 */
function fuzzyConsecutiveFuzz(hayTokens, nameTokens) {
  const n = nameTokens.length;
  if (n === 0 || n > hayTokens.length) return -1;
  for (let i = 0; i + n <= hayTokens.length; i++) {
    let fuzz = 0, ok = true;
    for (let j = 0; j < n; j++) {
      const mt = hayTokens[i + j], nt = nameTokens[j];
      if (mt === nt) continue;
      // Same guard as nameTokenMatch: an ordinary English word never becomes a
      // strain name by being one edit away from one. For a single-token name
      // like "Haze" this IS the whole match, which is how every "have you
      // heard of…" question was pulling in Haze strains.
      if (NO_FUZZ_WORDS.has(mt)) { ok = false; break; }
      if (nt.length >= 4 && mt.length >= 4 && lev(mt, nt, 1) <= 1) {
        fuzz++;
        if (fuzz > 1) { ok = false; break; }
      } else { ok = false; break; }
    }
    if (ok) return fuzz;
  }
  return -1;
}

// ─── Strain intent (Dec 6) ───────────────────────────────────────────
//
// THE FAILURE. On testitall, Dec 6, ordinary messages were pulling strain
// cards nobody asked for, and the model then talked about them as if the
// person had:
//   "long day on the forklift"            -> Kong, Hong-Kong (long ~ kong/hong)
//   "i think it's undersized"             -> Think-Different ("think")
//   "humidity ... during lights on"       -> Thai-Lights, Blue-Lights, ...
//   "trimming wet or dry"                 -> Or (a real strain, named "Or")
//
// THE RULE. A whole strain name, written out (any spacing or hyphens), can
// match anywhere. Anything looser (one word of a longer name, a typo-distance
// match, a single-word name that is also an ordinary English word) only counts
// when the message is about a strain: asksAboutAStrain, a strain follow-up, or
// a clear "have you tried X / growing X / smoking X" context.

const STRAIN_CONTEXT_CUES = [
  "have you tried", "you tried", "tried some", "try some", "have you had", "have you smoked",
  "have you grown", "ever grown", "growing", "grow some", "grew some", "smoking", "smoked some",
  "smoke some", "toking", "vaping", "dabbing", "picked up some", "got some", "bought some",
  "scored some", "seeds", "clone", "clones", "pheno", "the jar", "an eighth", "a quarter of",
];

/** Is this message about a strain, so a looser name match may count? */
export function hasStrainIntent(text) {
  if (asksAboutAStrain(text) || isStrainFollowUp(text)) return true;
  const t = " " + String(text || "").toLowerCase().replace(/[^a-z0-9'\s]/g, " ").replace(/\s+/g, " ") + " ";
  return STRAIN_CONTEXT_CUES.some((c) => t.includes(" " + c + " "));
}

// Single-word strain names that are also ordinary words or names. Written
// exactly, they still need strain intent: "trimming wet or dry" is not a
// question about the strain Or, and "the ice is melting" is not about Ice.
// Every single-word name of 3 letters or fewer is treated the same way.
const COMMON_SINGLE_NAMES = new Set((
  "acid african alchemy alaska aloha ambrosia americano amethyst amnesia anesthesia armageddon ash " +
  "atmosphere atomic avalon bananas bandana berkeley blackberry blaze blockhead bloodhound blowfish " +
  "blueberry blues blush bogart booger bootlegger butterscotch cactus cambodian candyland capers " +
  "carnival catfish cheese cheeseburger chemo chernobyl chloe chronic cirrus clementine congo cornbread " +
  "crypt dancehall destroyer diablo django domino dynamite earthquake edelweiss elephant elvis enigma " +
  "ether ethiopian euphoria everlast ewok frankenstein frida frostbite frosty funfetti future gelato " +
  "gemstone godzilla grapefruit gravity gremlin grimace gumbo hammerhead harlequin harmony hawaiian " +
  "haze headband headbanger hemlock hercules highwayman hobbit honduras huckleberry humboldt hurricane " +
  "ice ingrid jackalope jamaican jazz jesus juliet kaboom kahuna kilimanjaro kiss kraken kryptonite " +
  "lamborghini lavender lennon leonidas lifesaver limon locomotion lucy madagascar magnum malawi mammoth " +
  "mango medusa mexican midnight millennium mochi monolith moondance narnia nebula nepalese nova odyssey " +
  "ogre omega opium outlaw papaya pennywise permafrost pineapple pitbull primus queso rafael rainbow " +
  "recon remedy rockstar rubicon sage satori shaman shipwreck shoreline skywalker snowcap sputnik " +
  "strawberry sublime sunburn sunshine supergirl superglue supernatural supernova superstar swiss " +
  "tangerine tardis tesla thai toxic transformer trash trident trifecta trinity trix tyson versace " +
  "viper voodoo vortex waldo warlock watermelon webster whiteout wookie wreckage xanadu yummy zen"
).split(" "));

function singleNameNeedsIntent(token) {
  return token.length <= 3 || COMMON_SINGLE_NAMES.has(token);
}

// Words that appear in many strain names ("lights", "dream", "kush", "haze",
// "cookies") or are ordinary English ("think", "different", "batch"). One of
// them alone is never a reference to a longer name, intent or not.
const ENGLISH_NAME_WORDS = new Set((
  "think different batch dream lights light good medicine mother plant grandma grandmas stone " +
  "long day night star sun moon blue purple green white black red gold golden pink sour sweet " +
  "big little super mega ultra king queen lady girl boy man dog cat bear ghost train cookies cookie " +
  "candy cake pie cream juice berry lemon lime cherry grape apple orange banana mint fire ice " +
  "magic master power money love peace happy dank sugar honey spice diesel cheese haze kush"
).split(" "));

let commonNameTokens = null;
/** A name token found in 3 or more strain names, or an everyday word. */
function isCommonNameToken(token) {
  if (!commonNameTokens) {
    const counts = new Map();
    for (const s of loadStrains()) for (const t of new Set(s._nameTokens)) counts.set(t, (counts.get(t) || 0) + 1);
    commonNameTokens = new Set([...counts].filter(([, n]) => n >= 3).map(([t]) => t));
  }
  return commonNameTokens.has(token) || ENGLISH_NAME_WORDS.has(token);
}

// ─── Aliases (data/strain-aliases.json) ──────────────────────────────
let aliasCache = null;
function loadAliases() {
  if (aliasCache) return aliasCache;
  const raw = loadDataFile("strain-aliases.json");
  const byName = new Map(loadStrains().map((s) => [s.strain_name, s]));
  const intentOnly = new Set((raw.intent_only || []).map(normalizeAlias));
  aliasCache = [];
  for (const [say, name] of Object.entries(raw.aliases || {})) {
    const strain = byName.get(name);
    if (!strain) continue; // strain-match-check fails on this; never guess
    aliasCache.push({ tokens: normalizeAlias(say).split(" "), strain, intentOnly: intentOnly.has(normalizeAlias(say)) });
  }
  return aliasCache;
}
function normalizeAlias(s) {
  return String(s || "").toLowerCase().replace(/'/g, "").replace(/[^a-z0-9]+/g, " ").trim();
}

/** The strain an alias in the text points at, or null. */
export function resolveAlias(text, { intent = true } = {}) {
  const toks = normalizeAlias(text).split(" ").filter(Boolean);
  for (const a of loadAliases()) {
    if (a.intentOnly && !intent) continue;
    if (hasConsecutive(toks, a.tokens)) return a.strain;
  }
  return null;
}

/** Does an effect/flavor tag match a whole word? Exact, or token member for multi-word tags (P3). */
function tagMatchesWord(tag, word) {
  if (tag === word) return true;
  if (tag.indexOf(" ") !== -1) return tag.split(/\s+/).includes(word);
  return false;
}

/**
 * Search strains by keyword matching. Only returns results when the user's
 * message contains a strain NAME match — casual words like "relaxed" or
 * "happy" that match effects/flavors won't trigger retrieval on their own.
 * This lets the plant tab hold a normal conversation without pulling
 * strain cards on every message.
 *
 * @param {string} userMessage - The user's message text
 * @param {object} [constraints] - pre-parsed { excludedTypes, negatedTerms };
 *                 parsed internally when omitted (keeps existing callers working).
 * @returns {Array} Top matching strains (max 3), empty if no name match
 */
function tierRank(s) {
  return s.nameMatch === "exact" ? 0 : s.nameMatch === "fuzzy" ? 1 : 2;
}

const NO_HIT = Object.freeze({ nameHit: false, score: 0, nameMatch: null, tokenHits: 0, exactTokenHits: 0 });

export function searchStrains(userMessage, constraints = null, opts = {}) {
  const { excludedTypes, negatedTerms } = constraints || parseConstraints(userMessage);
  // Loose matches (one word of a longer name, a typo match, a common-word
  // single name) only count with strain intent. See "Strain intent" above.
  const intent = typeof opts.intent === "boolean" ? opts.intent : hasStrainIntent(userMessage);
  // People write "Fruity Loops", the file says Fruit-Loops: an alias counts as the full name.
  const aliasHits = new Set();
  {
    const toks = normalizeAlias(userMessage).split(" ").filter(Boolean);
    for (const a of loadAliases()) {
      if (a.intentOnly && !intent) continue;
      if (hasConsecutive(toks, a.tokens)) aliasHits.add(a.strain.strain_name);
    }
  }
  const strains = loadStrains();
  const msgLower = userMessage.toLowerCase().replace(/[^a-z0-9\s\-]/g, "");
  const words = msgLower.split(/\s+/).filter((w) => w.length > 2);
  // All alnum tokens (no length filter) for word-boundary name matching.
  const msgTokens = userMessage.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
  // Tokens eligible for fuzzy name matching (length ≥ 4, not negated).
  const fuzzTokens = msgTokens.filter((t) => t.length >= 4 && !negatedTerms.has(t));

  if (words.length === 0) return [];

  const all = strains
    // P0: hard-filter excluded types out of primary results.
    .filter((s) => !excludedTypes.has(s.strain_type))
    .map((strain) => {
      let score = 0;
      let nameHit = false;
      let nameMatch = null; // "exact" | "fuzzy" | "token"
      let tokenHits = 0;      // how many of the name's words were found
      let exactTokenHits = 0; // ...of those, how many matched letter-for-letter

      // Match the strain name on WORD BOUNDARIES, not as a substring (A2),
      // with up to one fuzzy substitution (P1): "cali mist" → "kali mist".
      const nameTokens = strain._nameTokens;
      let fz = nameTokens.length > 0 ? fuzzyConsecutiveFuzz(msgTokens, nameTokens) : -1;
      // A typo-distance match ("cali mist" -> Kali-Mist, "long" -> Kong) needs intent.
      if (fz > 0 && !intent) fz = -1;
      // A single-word name that is also an ordinary word needs intent, even written exactly.
      if (fz === 0 && nameTokens.length === 1 && !intent && singleNameNeedsIntent(nameTokens[0])) fz = -1;
      if (aliasHits.has(strain.strain_name)) {
        score += 5;
        nameHit = true;
        nameMatch = "exact";
      } else if (fz >= 0) {
        score += 5;
        nameHit = true;
        nameMatch = fz > 0 ? "fuzzy" : "exact";
      } else if (intent && nameTokens.length > 1) {
        // Fall back to whole-token name matching, fuzzy-tolerant, skipping
        // negated terms so "no indica" can't create a name hit. Only with
        // strain intent, and only for multi-word names: a single-word name
        // is matched whole or not at all.
        for (const nt of nameTokens) {
          if (nt.length <= 3) continue;
          for (const mt of fuzzTokens) {
            if (nameTokenMatch(mt, nt)) {
              score += 3;
              nameHit = true;
              tokenHits++;
              if (mt === nt) exactTokenHits++;
              nameMatch = nameMatch || "token";
              break;
            }
          }
        }
      }

      // Only score effects/flavors/type if there's already a name hit.
      // P0: skip negated terms. P3: word-boundary (exact token) matching.
      if (nameHit) {
        for (const word of words) {
          if (negatedTerms.has(word)) continue;
          for (const effect of strain.effects) if (tagMatchesWord(effect, word)) score += 2;
          for (const flav of strain.flavor) if (tagMatchesWord(flav, word)) score += 2;
          if (strain.strain_type === word) score += 2;
        }
      }

      // A miss returns a shared sentinel instead of a full copy of the strain.
      // Nearly every one of the ~2,350 rows misses on a normal message, and
      // copying each one (description included) just to filter it out on the
      // next line was most of this function's allocation.
      if (!nameHit) return NO_HIT;
      return { ...strain, score, nameHit, nameMatch, tokenHits, exactTokenHits };
    })
    // ONE FUZZY WORD IS NOT A STRAIN REFERENCE. "my landlord still hasn't
    // fixed the sink" was retrieving California-Hash-Plant, Pink-Champagne and
    // Pink-Hawaiian — `sink` is one edit from `pink`, `hasn` is one from
    // `hash` — and handing three strain cards to a message about plumbing.
    // Same family as the have/haze bug, and it matters more than cosmetics
    // now: lastResolvedStrain() walks history looking for a resolution, so a
    // stray fuzzy hit six turns back becomes the strain a later follow-up
    // inherits.
    //
    // A single EXACT word still resolves ("blue dream" -> Blue-Dream via the
    // consecutive path; "chemdawg" alone via this one). Only the one-word
    // TYPO tier goes, which is the tier that never had enough evidence.
    .filter((s) => !(s.nameMatch === "token" && s.tokenHits === 1 && s.exactTokenHits === 0))
    // One word of a longer name is a reference only when it is that name's
    // DISTINCTIVE word: "lights", "dream", "kush", "cookies", "different"
    // never are, intent or not. Two or more of the name's words still count.
    .filter((s) => !(s.nameMatch === "token" && s.tokenHits < 2 &&
      !s._nameTokens.some((t) => t.length > 3 && !isCommonNameToken(t) && msgTokens.includes(t))))
    .filter((s) => s.nameHit && s.score >= 3)
    // A name written out in full outranks a longer name that merely contains
    // it: "growing blue dream" leads with Blue-Dream, not Dark-Blue-Dream.
    // Among names written out, the longer one wins: "hawaiian thunder fuck"
    // is Hawaiian-Thunder-Fuck, not Hawaiian.
    .sort((a, b) => tierRank(a) - tierRank(b) ||
      (a.nameMatch === "exact" && b.nameMatch === "exact" ? b._nameTokens.length - a._nameTokens.length : 0) ||
      b.score - a.score || b.rating - a.rating);

  // When the user named a strain OUTRIGHT, drop the ONE-WORD partials riding
  // along behind it. "have you heard of brain candy" was returning Brain-Candy
  // plus Haze and Chocolate-Rain — one real answer and two strangers, all
  // three handed to the model as equally retrieved, on the exact question
  // Addendum C2 was written about.
  //
  // Only single-token partials go. A name that matched two or three of its own
  // words is real evidence of its own: "green crack or blue dream" surfacing
  // Super-Green-Crack is the retrieval working, and C02 in retrieval-check.mjs
  // exists to keep it that way.
  const hasFullName = all.some((s) => s.nameMatch === "exact" || s.nameMatch === "fuzzy");
  const hasExactName = all.some((s) => s.nameMatch === "exact");
  // ...and a typo-distance guess riding behind a name written out exactly:
  // "growing blue dream" is Blue-Dream, not also Blues (blue ~ blues).
  const scored = hasFullName
    ? all.filter((s) => (s.nameMatch !== "token" || s.tokenHits >= 2) && !(hasExactName && s.nameMatch === "fuzzy"))
    : all;

  return scored.slice(0, 3);
}

/**
 * Format matched strains into the [STRAIN CONTEXT] block for injection
 * into the user message before sending to the AI.
 *
 * @param {Array} strains - Matched strain objects from searchStrains()
 * @returns {string} Formatted context block or empty string
 */
export function formatStrainContext(strains, constraints = null, opts = {}) {
  const excluded = constraints && constraints.excludedTypes ? [...constraints.excludedTypes] : [];
  const hasStrains = strains && strains.length > 0;
  // Still emit the constraints note when retrieval returned nothing but the
  // user ruled a type out — so the model honors it either way.
  if (!hasStrains && excluded.length === 0) return "";

  // The community rating only when they asked about ratings (Dec 6: replies
  // were quoting "4.4/5" at people who asked how to trim).
  // opts.chat: the chat path, where cards are matched from free text. The
  // Discord /strain path names its strain on purpose and keeps the old block.
  const chat = Boolean(opts.chat);
  const wantsRating = !chat || /\b(rating|rated|ratings|reviews?|stars?|score)\b/i.test(opts.message || "");

  let block = "";

  if (hasStrains) {
    const entries = strains.map((s) => {
      // Names the way people say them: "Blue Dream", not "Blue-Dream".
      const parts = [`${chat ? displayStrainName(s.strain_name) : s.strain_name} (${s.strain_type})`];
      // Lead with each strain's distinctive details so the model has real
      // differences to grab and won't fall back on stock poetry.
      if (s.effects.length > 0) {
        parts.push(`Effects: ${s.effects.join(", ")}`);
        parts.push(`Dominant effect: ${s.effects[0]}`);
      }
      if (s.flavor.length > 0) parts.push(`Flavor: ${s.flavor.join(", ")}`);
      if (s.rating && wantsRating) parts.push(`Community rating: ${s.rating}/5`);
      if (s.description) parts.push(`Lineage / background: ${s.description}`);
      return parts.join("\n  ");
    });
    // Framed as lookup results, not as something the person said (Dec 6:
    // "Since you mentioned Think-Different", "the strain block up there").
    block = !chat
      ? `\n\n[STRAIN CONTEXT — retrieved from strain database. Describe each strain from THESE specifics (its own effects, flavor, lineage); do not reuse the same imagery across strains]\n${entries.join("\n\n")}`
      : "\n\n[STRAIN LOOKUP RESULTS: matched automatically from words in their message. The user did " +
      "NOT necessarily mention these strains: use one only if it is relevant to what they asked, and " +
      "never say they mentioned a strain unless its name is in their message. If none is relevant, " +
      "ignore this entirely. Describe a strain you do use from THESE specifics (its own effects, " +
      "flavor, lineage); don't reuse the same imagery across strains. Write names the way people " +
      "say them, as shown here]\n" + entries.join("\n\n");
  }

  if (excluded.length > 0) {
    block += `\n\n[USER CONSTRAINTS — the person has ruled these OUT: ${excluded.join(", ")}. Do not recommend an excluded type as a match. If you offer one as a deliberate exception, you MUST say so honestly and explain how to get the wanted effect from it.]`;
  }

  return block;
}

/** "Blue-Dream" -> "Blue Dream"; "Og-Kush" -> "OG Kush". How a person would write it. */
export function displayStrainName(name) {
  return String(name || "")
    .replace(/-+/g, " ")
    .replace(/\b(Og|Gsc|Lsd|Ocd|Wmd|Wsu|Wtf|Nypd|Lapd|Lvpk|Bsc|Acdc|Vcdc|Gto|Uw|Jr|Ak|Dj)\b/g, (m) => m.toUpperCase());
}

// ─── Strain name resolver (Phase 2.5) ───────────────────────────────
// Precise name→row resolution for the SAVE path. Unlike searchStrains
// (which scores loosely so it can pull context cards from a sentence), the
// resolver is strict: it must not let a loose substring match override a
// better tier. If nothing clears the bar it returns null, and the caller
// saves the literal term the user said (a correct user-typed name beats a
// confident wrong match).

let normalizedCache = null;

/**
 * Normalize a name for matching: lowercase, strip hyphens/punctuation,
 * collapse whitespace. "Northern-Lights" → "northern lights".
 */
export function normalizeStrainName(s) {
  return String(s || "")
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function loadNormalized() {
  if (normalizedCache) return normalizedCache;
  normalizedCache = loadStrains().map((s) => {
    const norm = normalizeStrainName(s.strain_name);
    return {
      strain_name: s.strain_name,
      strain_type: s.strain_type,
      _norm: norm,
      // Sibilant-folded form, computed once here instead of once per name
      // per closestStrainName() call (that was ~2,350 regex replaces per
      // call, and suggestStrainCorrection makes up to 150 calls a message).
      _folded: foldSibilants(norm),
      _tokens: new Set(norm.split(" ").filter(Boolean)),
    };
  });
  return normalizedCache;
}

/**
 * Resolve a free-text strain phrase to a dataset row, strictly.
 *
 * Tiers, highest priority first:
 *   1. exact normalized equality
 *   2. dataset name startsWith the query (at a word boundary)
 *   3. token-subset: every query token is a whole token in the name
 *      (only for multi-token queries, so a single common word like
 *      "purple" can't drag in a random purple strain)
 *
 * @param {string} query
 * @returns {{ strain_name: string, strain_type: string, tier: string } | null}
 */
export function resolveStrainName(query) {
  const q = normalizeStrainName(query);
  if (!q) return null;
  const qTokens = q.split(" ").filter(Boolean);
  if (qTokens.length === 0) return null;

  // How people say it ("fruity loops") counts as the exact name.
  const alias = aliasExact(query);
  if (alias) return { strain_name: alias.strain_name, strain_type: alias.strain_type, tier: "exact" };

  const strains = loadNormalized();
  let prefixHit = null;
  let subsetHit = null;

  for (const s of strains) {
    if (s._norm === q) {
      // Exact always wins — return immediately.
      return { strain_name: s.strain_name, strain_type: s.strain_type, tier: "exact" };
    }
    if (!prefixHit && s._norm.startsWith(q + " ")) prefixHit = s;
    if (!subsetHit && qTokens.length >= 2 && qTokens.every((t) => s._tokens.has(t))) {
      subsetHit = s;
    }
  }

  const hit = prefixHit || subsetHit;
  if (!hit) return null;
  return {
    strain_name: hit.strain_name,
    strain_type: hit.strain_type,
    tier: prefixHit ? "prefix" : "subset",
  };
}

/**
 * Closest-match "did you mean" resolver (P1, read-only). Returns the single
 * best fuzzy DB-name match for a token/phrase above a high confidence bar
 * (normalized Levenshtein similarity ≥ 0.8), else null. NEVER used to mutate
 * retrieval or the save path — only to surface a gentle spelling suggestion.
 *
 * @param {string} query
 * @returns {{ strain_name: string, similarity: number } | null}
 */
/**
 * Fold the z-for-s spelling this industry runs on.
 *
 * Zkittlez, Zour Apple, Zweet Tooth, Runtz, Gelatti Zushi — swapping s for z
 * is a naming convention, not a typo, and it means the obvious human spelling
 * of a strain is two edits from the real one. "skittles" against "Zkittlez"
 * scores 0.75 and never reaches the 0.84 bar, so the bot answered "never
 * heard of that one" about one of the better-known strains in the file.
 *
 * Folding both sides before measuring makes that pair identical, and it is
 * SAFE TO DO: folding z to s across all 2,350 distinct names in the database
 * produces ZERO collisions, so it can never make two real strains look like
 * each other. It only ever closes the gap between what a person types and the
 * stylised spelling on the jar.
 */
function foldSibilants(norm) {
  return norm.replace(/z/g, "s");
}

export function closestStrainName(query) {
  const q = normalizeStrainName(query);
  if (!q || q.length < 4) return null;

  const qFolded = foldSibilants(q);
  const names = loadNormalized();
  let best = null;
  let bestSim = 0;
  for (const s of names) {
    const longer = Math.max(q.length, s._norm.length);
    // Prefilter: similarity ≥ 0.8 means distance ≤ 20% of the longer string.
    const maxDist = Math.floor(longer * 0.2);
    const d = lev(qFolded, s._folded, maxDist);
    if (d > maxDist) continue;
    const sim = 1 - d / longer;
    if (sim > bestSim) {
      bestSim = sim;
      best = s;
      if (sim === 1) break;
    }
  }

  if (best && bestSim >= 0.8) {
    return { strain_name: best.strain_name, similarity: bestSim };
  }
  return null;
}

/** The strain whose alias is exactly this phrase (the whole phrase, not inside it), or null. */
function aliasExact(phrase) {
  const q = normalizeAlias(phrase);
  if (!q) return null;
  const a = loadAliases().find((x) => x.tokens.join(" ") === q);
  return a ? a.strain : null;
}

let exactNameSet = null;
function getExactNameSet() {
  if (exactNameSet) return exactNameSet;
  exactNameSet = new Set(loadNormalized().map((s) => s._norm));
  return exactNameSet;
}

let exactNameMap = null;

/**
 * Exact-equality name lookup (normalized). O(1) per call — safe to run over
 * every n-gram of a message. Used by the save path to find a real strain
 * name EMBEDDED in sentence scaffolding ("bro you didn't save blue dream")
 * without any fuzzy risk: it fires only on a verbatim dataset name.
 *
 * @param {string} phrase
 * @returns {{ strain_name: string, strain_type: string, tier: "exact" } | null}
 */
export function resolveExactName(phrase) {
  if (!exactNameMap) {
    exactNameMap = new Map();
    for (const s of loadNormalized()) {
      if (!exactNameMap.has(s._norm)) exactNameMap.set(s._norm, s);
    }
  }
  const q = normalizeStrainName(phrase);
  const hit = q ? exactNameMap.get(q) || aliasExact(phrase) : null;
  return hit
    ? { strain_name: hit.strain_name, strain_type: hit.strain_type, tier: "exact" }
    : null;
}

/**
 * Scan a message for an apparent strain reference the user MISSPELLED, and
 * return the single best "did you mean" — { wrote, suggestion, similarity } —
 * or null. Read-only surface for the context block (P1); never mutates
 * retrieval or the save path. Skips phrases that are already exact DB names
 * (so a correctly-typed strain is never "corrected" into a different one).
 */
export function suggestStrainCorrection(message, opts = {}) {
  // A spelling guess is a loose match: only when the message is about a strain
  // ("my grandma used to make cookies" is not a misspelled Wookies).
  const intent = typeof opts.intent === "boolean" ? opts.intent : hasStrainIntent(message);
  if (!intent) return null;
  // An alias is how people say the name, not a misspelling to correct.
  if (resolveAlias(message, { intent })) return null;
  const toks = String(message || "").toLowerCase().split(/[^a-z0-9]+/).filter((t) => t.length >= 3);
  const cands = new Set();
  for (let i = 0; i < toks.length; i++) {
    if (toks[i].length >= 5) cands.add(toks[i]);
    if (i + 1 < toks.length) cands.add(toks[i] + " " + toks[i + 1]); // adjacent bigram
  }

  const exact = getExactNameSet();
  let best = null;
  let bestSim = 0;
  let budget = 150; // cap work in the request path
  for (const cand of cands) {
    if (budget-- <= 0) break;
    const norm = normalizeStrainName(cand);
    if (!norm || exact.has(norm)) continue; // already a real, correctly-typed name
    const hit = closestStrainName(cand);
    if (hit && normalizeStrainName(hit.strain_name) !== norm && hit.similarity > bestSim) {
      bestSim = hit.similarity;
      best = { wrote: cand, suggestion: hit.strain_name, similarity: hit.similarity };
    }
  }

  // Strong enough to be a single clear correction.
  //
  // The old upper guard was `bestSim < 1`, meaning "never correct a name that
  // is already right". That job is done above, twice: `exact.has(norm)` skips
  // correctly-typed names, and the loop only keeps a hit whose name DIFFERS
  // from what was written. The upper bound was redundant, and once sibilant
  // folding landed it became actively wrong — "skittles" against "Zkittlez"
  // now measures 1.0, which is exactly the correction worth making.
  if (best && bestSim >= 0.84) return best;
  return null;
}

// ─── Carrying a resolved strain across turns (Addendum C2) ──────────
//
// THE FAILURE. Brain-Candy is in the dataset — Insanity Strains, The Loops ×
// White Widow × Northern Lights.
//
//   Turn 1  "Have you heard of brain candy"  -> accurate, grounded answer
//   Turn 2  "What's it lineage"              -> "not ringing anything in the
//                                               database... no real lineage"
//   Turn 3  "Yeah it is check again"         -> "I already checked"
//
// It never checked. Retrieval runs per message; turn 2 contains no strain
// name, so nothing was looked up, and the model reported the empty context as
// absence from the database.
//
// This is the same shape as the crisis window and the age band: something the
// system knew on turn 1 and had forgotten by turn 2. Built the same way as the
// crisis window specifically — a pure function over history, no schema change,
// no state to get out of sync.

const CARRY_TURNS = 6;

/** User messages, newest first, capped. */
function recentUserMessages(history, cap) {
  return (history || [])
    .filter((m) => m && m.role === "user" && typeof m.content === "string")
    .slice(-cap * 2) // assistant turns interleave
    .reverse()
    .slice(0, cap);
}

/**
 * The most recent strain that actually RESOLVED in this thread.
 *
 * Re-runs the existing extractor over recent user messages rather than
 * storing anything — the same reason derivePostCrisisState replays history
 * instead of adding a column. A stored value can disagree with the code that
 * produced it; a replay cannot.
 *
 * @param {Array<{role:string,content:string}>} history
 * @param {number} [cap]
 * @returns {{ strains: Array, source: string } | null}
 */
export function lastResolvedStrain(history, cap = CARRY_TURNS) {
  for (const m of recentUserMessages(history, cap)) {
    const hits = searchStrains(m.content);
    if (hits.length > 0) return { strains: hits, source: m.content };
  }
  return null;
}

// Does this turn name or ask about a specific strain? Moved here from
// chat-send.js so the follow-up and re-check helpers can share it and the
// harness can reach it. Deliberately conservative: it only ever NARROWS when
// the retrieval-miss grounding line fires.
const STRAIN_ASK_CUES = [
  "strain", "strains", "cultivar", "phenotype", "pheno", "cut of",
  "heard of", "know of", "ever tried", "ever had", "ever smoked",
  "tell me about", "what about", "how about", "what's in", "whats in",
  "any good", "is it good", "worth trying", "lineage", "genetics",
  "crossed with", "bred", "breeder",
];

export function asksAboutAStrain(text) {
  const t = " " + String(text || "").toLowerCase() + " ";
  return STRAIN_ASK_CUES.some((c) => t.includes(c));
}

/**
 * The most recent user message that was ASKING about a strain BY NAME, whether
 * or not it resolved. This is what "check again" re-runs against — the turn
 * that missed is exactly the one worth another look.
 *
 * Bare follow-ups are skipped even though they trip asksAboutAStrain: "what's
 * it lineage" contains the cue word `lineage` but no name, so re-running the
 * lookup against it would search for nothing and call that a second check.
 *
 * @returns {string|null}
 */
export function lastStrainQuery(history, cap = CARRY_TURNS) {
  for (const m of recentUserMessages(history, cap)) {
    if (searchStrains(m.content).length > 0) return m.content;
    if (asksAboutAStrain(m.content) && !isStrainFollowUp(m.content)) return m.content;
  }
  return null;
}

// Attribute words that make a question ABOUT a strain even with no name in it.
const ATTRIBUTE_CUES = [
  "lineage", "genetics", "parents", "parentage", "cross", "crossed", "bred",
  "breeder", "flavor", "flavour", "taste", "tastes", "smell", "smells", "nose",
  "terps", "terpene", "terpenes", "effect", "effects", "high", "rating",
  "indica", "sativa", "hybrid", "thc", "cbd", "potency", "strength",
];
// Pronoun references that point back at something already named.
const PRONOUN_CUES = [
  " it ", " its ", " it's ", " that one ", " this one ", " that strain ",
  " this strain ", " them ", " they ", " those ",
];
const FOLLOWUP_MAX_WORDS = 8;

/**
 * Does this turn look like a follow-up about a strain named earlier?
 *
 * Two ways in, and BOTH require an attribute word. A pronoun on its own is
 * every third sentence in English ("how's it going") and would turn the carry
 * into a strain card stapled to small talk.
 *
 *   1. attribute + a pronoun reference   — "what's it lineage"
 *   2. attribute + a short bare question — "what's the flavor", "lineage?"
 */
export function isStrainFollowUp(text) {
  const raw = String(text || "").toLowerCase();
  const padded = " " + raw.replace(/[^\w'\s]/g, " ").replace(/\s+/g, " ").trim() + " ";
  const words = padded.trim().split(/\s+/).filter(Boolean);
  if (words.length === 0) return false;

  const hasAttribute = ATTRIBUTE_CUES.some((c) => padded.includes(" " + c + " "));
  if (!hasAttribute) return false;

  const hasPronoun = PRONOUN_CUES.some((c) => padded.includes(c));
  return hasPronoun || words.length <= FOLLOWUP_MAX_WORDS;
}

// "You're wrong, go look." Narrow on purpose: the cost of a miss is one turn
// of the old behavior, and the cost of a false positive is re-running a lookup
// that was going to run anyway.
const RECHECK_CUES = [
  "check again", "check it again", "look again", "look it up again",
  "search again", "try again", "look harder", "look it up",
  "it's in there", "its in there", "it is in there", "theyre in there",
  "in the database", "you have it", "you do have it", "you do know",
  "yes it is", "yeah it is", "yes you do", "yeah you do", "yes it does",
  "it does exist", "it exists", "it is real", "its real", "it's real",
];

/** Is the user telling us the record exists and asking for another look? */
export function wantsRecheck(text) {
  const t = " " + String(text || "").toLowerCase().replace(/\s+/g, " ").trim() + " ";
  return RECHECK_CUES.some((c) => t.includes(c));
}

// ─── Lookup state (Addendum C2, part two) ───────────────────────────
//
// THE MORE IMPORTANT HALF. Three distinct states were collapsing into one
// empty context block, and the model read all three as "not in the database":
//
//   query ran, record found  -> answer from the record
//   query ran, no record     -> "that's not in what I've got"
//   NO QUERY RAN             -> never claim absence; ask which strain
//
// Absence of a query is not evidence of absence. Passing the state explicitly
// is what makes that rule enforceable instead of aspirational.

/**
 * How a miss is said, wherever one is described (here and the /strain tier
 * notes in api/strain-lookup.js). Not finding a strain is a gap in the notes,
 * never evidence the strain isn't real: plenty of real strains aren't in the
 * file, and "sounds made up" tells someone holding a jar they're wrong.
 */
export const MISS_TONE =
  " The database doesn't have every strain, and there are plenty you've" +
  " never heard of, so say it like that: it's not in your notes. Never" +
  " suggest the strain is fake, made up or misremembered, or that they got" +
  " it wrong.";

/**
 * @param {"hit"|"miss"|"not_attempted"} state
 * @param {{ carried?: boolean, rechecked?: boolean }} [opts]
 * @returns {string} block to append to the user message, or "" for a plain hit
 */
export function formatLookupState(state, opts = {}) {
  const rechecked = opts.rechecked
    ? " You looked again just now, at their request — so you did check, and you can say so."
    : "";

  if (state === "hit") {
    if (!opts.carried && !opts.rechecked) return ""; // the record speaks for itself
    return (
      "\n\n[STRAIN LOOKUP: HIT." +
      (opts.carried
        ? " This is the strain they were already talking about, carried forward from" +
          " earlier in this thread. Answer the question they actually asked from the" +
          " record above — do not re-introduce the strain and do not ask which one" +
          " they mean, they already told you."
        : "") +
      rechecked +
      "]"
    );
  }

  if (state === "miss") {
    return (
      "\n\n[STRAIN LOOKUP: MISS. Searched the strain database for this turn and" +
      " found nothing." +
      rechecked +
      " You do not know this strain. Say so plainly — do not hedge, do not say" +
      " you have heard the name, do not describe effects or lineage." +
      MISS_TONE +
      "]"
    );
  }

  return (
    "\n\n[STRAIN LOOKUP: NOT ATTEMPTED. No strain name was given this turn and" +
    " none is carried from earlier, so nothing was searched. You have NO" +
    " information either way. Do NOT say it isn't in the database, that you" +
    " haven't heard of it, or that you already checked — none of that is true." +
    " Ask which strain they mean.]"
  );
}
