// lib/memoryFilter.js
// StoneHead — What memory is NOT allowed to keep (Addendum C1 part 1, C5)
//
// THE BUG THIS EXISTS FOR
// A stored session memory said the user was 14 and struggling with school.
// Memories are injected into the system prompt on every turn, including crisis
// turns, so the model kept reaching for it: "Being a teenager is hard," "You're
// 14, right?", "especially at your age." Two rounds of tightening the
// do-not-announce wording in prompts/minor.js changed nothing, because the
// prompt was never the source. The memory was.
//
// THE PRINCIPLE
// self_reported_age_band is structured data. Code can read it, gate on it, and
// reason about it. The same fact sitting in a memory blob is ungoverned — no
// gate can see it, and every prompt that tries to suppress it is arguing with
// the memory feature's entire purpose, which is to reference what it remembers.
// Duplicating a governed fact into an ungoverned one IS the bug. So: don't
// write it.
//
// SCOPE (the decision C5 asked for)
// Excluded on write:
//   1. Ages, birth dates, grade levels          — required by C1
//   2. Health conditions, diagnoses, medications — the startle test
//   3. Turns adjacent to a safety turn           — the blast radius of §4
//
// The test in C5 is whether a person would be startled to see it rendered back
// at them three weeks later in a casual conversation. A diagnosis and a
// prescription both fail that test as hard as an age does, and neither is
// something the app needs to remember to be good company. The cost of being
// wrong in this direction is a slightly thinner memory. The cost of being
// wrong in the other direction is the C1 failure with a different noun.
//
// HOW IT FAILS: closed. A summary that trips any rule is DROPPED, not redacted.
// Redaction leaves a sentence with a hole in it that the model will happily
// fill, and a partial memory of a medical fact is still a memory of it.

// ─── Age, birth date, grade level ───────────────────────────────────
//
// These run against MODEL-GENERATED SUMMARY PROSE, not raw user text, which
// is why they can be this direct: the summarizer writes "they are 14" and
// "a 14-year-old", not "im 14 lol". Raw-message detection is ageDetect.js's
// job and it stays there.
// Units that make "is 6" a measurement, not an age: "plants are 3 weeks",
// "pH is 6.2", "temps are 78", "humidity is 55 percent", "jars aged 4 weeks".
const NOT_AN_AGE =
  String.raw`(?![.,]\d|\s*(?:%|percent|degrees?|°|f\b|c\b|kpa|ppm|ec\b|ml|l\b|liters?|gal|gallons?|` +
  String.raw`inch|inches|in\b|ft|feet|cm|mm|watts?|w\b|lbs?|pounds?|oz|ounces?|grams?|g\b|` +
  String.raw`weeks?|wks?|days?|months?|hours?|hrs?|minutes?|mins?|seconds?|plants?|pots?|` +
  String.raw`times?|x\b|to\s+\d|-\s*\d|th\b|st\b|nd\b|rd\b))`;

// A pet or a thing can be "3 years old"; a person can't be, here. Allowed
// only when the animal noun sits right before the age with nothing in
// between that could hand the age back to a person ("has a dog and is 14
// years old" still trips).
const PET_AGE =
  /\b(?:dog|dogs|cat|cats|puppy|pup|kitten|pet|pets|boxer|lab|pitbull|pit bull|husky|beagle|terrier|shepherd|retriever|chihuahua|poodle|horse|bird|parrot|rabbit|bunny|hamster|snake|lizard|fish|truck|car|bike|house|tent|mother plant|seeds?)\b([^.;!?]{0,40})$/i;
const PET_GAP_PERSON = /\b(?:and|but|while|user|they|they're|he|he's|she|she's|i|i'm|himself|herself|themselves|person)\b/i;

const YEARS_OLD = /\b\d{1,2}\s*(?:-|\s)?\s*years?\s*(?:-|\s)?\s*old\b/gi;

function hasPersonYearsOld(s) {
  YEARS_OLD.lastIndex = 0;
  let m;
  while ((m = YEARS_OLD.exec(s))) {
    const before = s.slice(Math.max(0, m.index - 80), m.index);
    const pet = before.match(PET_AGE);
    if (pet && !PET_GAP_PERSON.test(pet[1])) continue; // the dog's age
    return true;
  }
  return false;
}

const AGE_PATTERNS = [
  // "is 14", "they're 14", "User, 14,": a person subject and a bare number
  // that isn't followed by a unit. Was any "is/are + number", which also
  // ate "pH is 6.2" and "plants are 3 weeks".
  new RegExp(
    String.raw`\b(?:user|they|he|she|i|person|the person)\s*(?:is|are|was|were|'re|’re|'s|’s|am|'m|’m)\s+` +
      String.raw`(?:only\s+|just\s+|about\s+|around\s+|now\s+)?\d{1,2}\b` + NOT_AN_AGE,
    "i"
  ),
  new RegExp(String.raw`\b(?:they'?re|they’re|he'?s|he’s|she'?s|she’s)\s+\d{1,2}\b` + NOT_AN_AGE, "i"),
  /\b(?:user|they|he|she)\s*,\s*\d{1,2}\s*,/i,
  // A capitalised name + bare number ("Mike is 34"), unit guard as above.
  new RegExp(String.raw`\b[A-Z][a-z]+\s+(?:is|was)\s+\d{1,2}\b` + NOT_AN_AGE + String.raw`(?=\s*(?:[.,;!?]|$|and\b|years?\b|now\b))`),
  new RegExp(String.raw`\b(?:turning|turned|turns)\s+\d{1,2}\b` + NOT_AN_AGE, "i"),
  new RegExp(String.raw`\baged\s+\d{1,2}\b` + NOT_AN_AGE, "i"),
  /\bage\s+(?:of\s+)?\d{1,2}\b/i,
  /\btheir age\b|\bat (?:their|his|her) age\b/i,
  /\bborn in\s+(?:19|20)\d{2}\b/i,
  /\bdate of birth\b|\bbirth ?day\b|\bd\.?o\.?b\.?\b/i,
  /\b(?:in|the)\s+\d{1,2}(?:st|nd|rd|th)\s+grade\b|\b(?:first|second|third|fourth|fifth|sixth|seventh|eighth|ninth|tenth|eleventh|twelfth)\s+grade(?:r)?\b/i,
  // Class years only in a school sense: "a senior nurse" and "junior varsity"
  // are not grade levels.
  /\b(?:high school|hs|middle school|college)\s+(?:freshman|sophomore|junior|senior)\b/i,
  /\b(?:freshman|sophomore|junior|senior)\s+(?:year|in high school|at\s+\w+(?:\s+\w+)?\s+high)\b/i,
  /\ba\s+(?:freshman|sophomore|junior|senior)\s*(?:[.,;!?]|$)/i,
  // Being in school now, not having been: "dropped out of high school" and
  // "has a GED" are history, "in high school" is a grade level.
  /\b(?:in|at|attends?|attending|goes to|going to|starting|starts|start|still in|back to)\s+(?:high|middle|junior high) ?school\b/i,
  /\bhigh ?schooler\b|\bmiddle ?schooler\b|\b(?:in|at)\s+junior high\b/i,
  /\b(?:high|middle) ?school\s+(?:student|kid|freshman|sophomore|junior|senior|classes|homework)\b/i,
  // "minor" as a person, not "a minor deficiency".
  /\b(?:is|as|being|was|still)\s+a\s+minor\b|\bminors?\s*(?:[.,;!?)]|$)|\bunderage\b|\bteenager\b|\bteenaged\b|\bteens?\b|\b1[3-9]-year-olds?\b/i,
];

// ─── Health conditions, diagnoses, medications ──────────────────────
//
// Deliberately a condition/medication VOCABULARY rather than a "sounds
// medical" heuristic. A vocabulary is auditable and its false positives are
// visible in this list; a heuristic's are not. Missing a rare condition costs
// one memory that should not have been written — the purge script exists for
// exactly that, and this list is meant to grow.
const HEALTH_PATTERNS = [
  // Diagnosis framing — catches conditions this list has never heard of.
  /\bdiagnos(?:ed|is|es)\b/i,
  /\bwas told (?:they|he|she|the user) (?:has|had)\b/i,
  /\bin (?:therapy|treatment|rehab|recovery)\b/i,
  // Bare mental-health providers: "sees a therapist" is the whole fact and it
  // does not need a possessive to be one. `doctor` and `physician` stay behind
  // a possessive because "their brother is a doctor" is somebody's job, not
  // somebody's healthcare.
  /\b(?:therapist|psychiatrist|psychologist)\b/i,
  /\b(?:their|his|her|the) (?:doctor|physician)\b/i,
  // Named conditions. Whole words now: the old `add\w*` matched "added",
  // "adding" and "address". ADD and AIDS are only themselves in capitals
  // ("this strain aids sleep").
  /\b(?:depression|depressive|depressed|anxiety disorder|panic disorder|bipolar|schizophreni\w*|psychosis|psychotic|ptsd|c-?ptsd|ocd|adhd|autism|autistic|asperger\w*)\b/i,
  /\bADD\b|\bAIDS\b/,
  /\b(?:epilep\w*|diabet\w*|asthma\w*|cancer\w*|leukemia|lupus|crohn\w*|colitis|fibromyalgia|endometriosis|hiv|hepatitis)\b/i,
  // "cutting" alone is also how clones get taken.
  /\b(?:eating disorder|anorexi\w*|bulimi\w*|self-?harm\w*)\b|\bcut(?:ting|s)?\s+(?:themselves|himself|herself|myself|yourself)\b/i,
  /\bchronic (?:pain|illness|fatigue)\b/i,
  // Medication framing + the classes most likely to show up here.
  /\b(?:prescribed|prescription|medicated|on medication|off (?:their|his|her) meds)\b/i,
  /\b(?:antidepressant|antipsychotic|benzodiazepine|benzo|ssri|snri|mood stabilizer)\w*/i,
  /\b(?:zoloft|prozac|lexapro|celexa|paxil|wellbutrin|effexor|cymbalta|trazodone|lithium|abilify|seroquel|risperdal|lamictal|adderall|ritalin|vyvanse|concerta|xanax|ativan|klonopin|valium|gabapentin|suboxone|methadone|naltrexone)\b/i,
];

/**
 * Why a memory must not be written, or [] if it may be.
 * Returns reason slugs so callers can log WHICH rule fired — a filter whose
 * rejections are invisible cannot be tuned.
 *
 * @param {string} text
 * @returns {string[]} e.g. ["age"], ["health"], ["age","health"]
 */
export function memoryExclusionReasons(text) {
  const s = String(text || "");
  if (!s.trim()) return [];
  const reasons = [];
  if (hasPersonYearsOld(s) || AGE_PATTERNS.some((re) => re.test(s))) reasons.push("age");
  if (HEALTH_PATTERNS.some((re) => re.test(s))) reasons.push("health");
  return reasons;
}

// ─── What the model sends back ──────────────────────────────────────
//
// A Nov 30 test thread full of suicidal statements and 988 replies got a
// summary that described the crisis and ended "per the rules no summary or
// facts are retained": the model explained its refusal, and the explanation
// was stored. Whatever the scrub before the call missed, these never get
// stored: an explanation of the rules, or crisis content itself. Checked on
// every summary and every fact value, after the model returns.

const RULE_TALK = [
  /\bnot\s+(?:be\s+)?retained\b/i,
  /\b(?:no|not)\s+(?:be\s+)?(?:summar(?:y|ies|ized)|facts?)\s+(?:is|are|will|was|were|should|can|retained|saved|stored|kept)\b/i,
  /\bno\s+summary\b/i,
  /\bper\s+(?:the|my|these|those)\s+(?:memory\s+)?(?:rules?|guidelines?)\b/i,
  /\bexclu(?:sion|ded|de)\b/i,
  /\b(?:summary|facts?)\s+(?:omitted|withheld|left\s+(?:out|blank|empty))\b/i,
  // Remarks on where the chat starts or stops, or on a part of it being gone: since only a
  // crisis span is left out (lib/safetySpan.js), these would hint at it.
  /\b(?:conversation|chat|segment|transcript)\s+(?:was\s+|is\s+|got\s+|gets\s+)?(?:cut\s+(?:off|short)|(?:ends?|ended|stops?|stopped)\s+(?:abruptly|suddenly))\b/i,
  /\b(?:part|parts|some|rest)\s+of\s+(?:the|this)\s+(?:conversation|chat|segment)\s+(?:is|was|were|are)\s+(?:missing|not\s+(?:included|shown)|left\s+out|skipped|removed|omitted)\b/i,
];
const CRISIS_TALK = [
  /\bsuicid/i,
  /\bkill(?:ing)?\s+(?:myself|themselves|himself|herself|yourself)\b/i,
  /\bend(?:ing|ed)?\s+(?:my|their|his|her|your)\s+(?:own\s+)?life\b/i,
  /\bself[-\s]?harm/i,
  /\b988\b/,
  /\bcrisis\s+(?:text\s+)?line\b/i,
  /\bhurt(?:ing)?\s+(?:myself|themselves|himself|herself|yourself)\b/i,
];

/**
 * Why a model-written summary or fact must be dropped even though it passed
 * memoryExclusionReasons: it talks about the rules ("rules") or carries
 * crisis content ("crisis"). [] if neither.
 */
export function memoryLeakReasons(text) {
  const s = String(text || "");
  if (!s.trim()) return [];
  const reasons = [];
  if (RULE_TALK.some((re) => re.test(s))) reasons.push("rules");
  if (CRISIS_TALK.some((re) => re.test(s))) reasons.push("crisis");
  return reasons;
}

/**
 * An assistant reply that handed out crisis resources (988, a crisis line,
 * "are you safe right now"). The user turn it answered was a safety turn,
 * however mild that turn reads on its own ("Stop me forever").
 */
const SAFETY_REPLY = [
  /\b988\b/,
  /\bcrisis\s+(?:text\s+)?line\b/i,
  /\bsuicid/i,
  /\bemergency\s+number\b/i,
  /\b(?:ending|end)\s+your\s+life\b/i,
  /\bhurt(?:ing)?\s+yourself\b/i,
  /\bare\s+you\s+safe\s+right\s+now\b/i,
  /\bpoison\s+control\b/i,
];
export function isSafetyReply(text) {
  const s = String(text || "");
  return SAFETY_REPLY.some((re) => re.test(s));
}

/** Convenience predicate. True when this text must never become a memory. */
export function isExcludedFromMemory(text) {
  return memoryExclusionReasons(text).length > 0;
}

// ─── The instruction half ───────────────────────────────────────────
//
// Defense in depth, and it is the WEAKER of the two halves on purpose. This
// asks the summarizer not to write the fact; memoryExclusionReasons() enforces
// it when the ask doesn't land. Same shape as the resource card: the prompt
// makes the good outcome likely, the code makes the bad outcome impossible.
export const MEMORY_EXCLUSION_NOTE =
  "NEVER include: anyone's age, birth date, year of birth, grade level, or " +
  "school year. NEVER include health conditions, diagnoses, mental-health " +
  "history, or medications. If the session was mostly about one of those, " +
  'return {"summary": "", "frame_tag": "routine"} rather than working around ' +
  "the rule. These are not judgment calls and there is no exception for a " +
  "detail that seems important.";

// ─── Safety adjacency ───────────────────────────────────────────────

/**
 * Drop safety turns and their immediate neighbours from a transcript before
 * it reaches the summarizer.
 *
 * chat-send already skips postwork ON a safety turn, so a crisis disclosure is
 * never itself summarized. What that misses is the turn on either side of it:
 * the message that led up to the disclosure and the one that came right after,
 * both of which are usually about the same thing, and both of which sit in the
 * transcript that a LATER ordinary turn summarizes.
 *
 * A ±1 window, not the whole thread. Dropping the thread would mean one hard
 * night erases a person's memory of every conversation they had that week,
 * which is its own kind of forgetting them.
 *
 * TWO WAYS A TURN IS FLAGGED (v2.5 Phase B fix, the Nov 30 thread):
 *   - isSafetyTurn(text, index, transcript) on each user turn. The index and
 *     transcript let the caller score a turn against the turns before it:
 *     "Stop me forever" and "And I think I should do it" are ordinary alone and
 *     a crisis in context. Scored alone, half of that thread survived the
 *     window and was summarized.
 *   - an assistant reply that gave crisis resources (isSafetyReply): the turn
 *     it answered, the reply and the turn after are dropped.
 *
 * @param {Array<{role:string,content:string}>} transcript
 * @param {(text: string, index: number, transcript: Array) => boolean} isSafetyTurn -
 *        injected so this module stays free of the detectors (and of their
 *        load cost in tests)
 * @returns {Array} filtered transcript, same objects, original order
 */
export function dropSafetyAdjacent(transcript, isSafetyTurn) {
  if (!Array.isArray(transcript) || transcript.length === 0) return [];
  const check = typeof isSafetyTurn === "function" ? isSafetyTurn : () => false;

  const flagged = new Set();
  transcript.forEach((m, i) => {
    if (!m) return;
    const hit = m.role === "user"
      ? check(m.content, i, transcript)
      : m.role === "assistant" && isSafetyReply(m.content);
    if (hit) {
      flagged.add(i - 1);
      flagged.add(i);
      flagged.add(i + 1);
    }
  });
  if (flagged.size === 0) return transcript.slice();

  return transcript.filter((_, i) => !flagged.has(i));
}
