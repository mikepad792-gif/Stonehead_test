// scripts/strain-match-check.mjs
// Compound-word matching regression harness.
//
// Convention matches scripts/frame-check.mjs: node:assert, dynamic import,
// numbered case IDs in failure messages.
//
// STRAIN NAMES ARE VERIFIED AGAINST data/strains.json. The dataset stores
// names slug-style ("Blue-Dream", "Og-Kush", "Longbottom-Leaf"), so the
// spaced spellings in the original spec were corrected to the exact dataset
// strings before this file was trusted — a name that isn't in the file makes
// a green test meaningless. Block E below re-checks that on every run, so
// this can't silently rot if the dataset changes.

import assert from "node:assert";

const { containsWholeWord } = await import("../lib/strainSearch.js");
const { loadDataFile } = await import("../lib/dataFile.js");

// ── A: the actual bug. Real names from strains.json. ──
// Each pair is (what the user typed, what the data holds).
const SPLIT_JOIN = [
  ["A01", "have you heard of long bottom leaf", "Longbottom-Leaf"],
  ["A02", "have you heard of longbottom leaf",  "Longbottom-Leaf"],
  ["A03", "what about chemssister",             "Chems-Sister"],
  ["A04", "what about chems sister",            "Chems-Sister"],
  ["A05", "tell me about white kush",           "White-Kush"],
  ["A06", "tell me about whitekush",            "White-Kush"],
  ["A07", "is thaihaze any good",               "Thai-Haze"],
  ["A08", "is thai haze any good",              "Thai-Haze"],
];

for (const [id, message, name] of SPLIT_JOIN) {
  assert.ok(
    containsWholeWord(message, name),
    `${id}: "${message}" should match strain "${name}"`
  );
}

// ── B: everything the token pass already got right must STILL pass. ──
// If the joined pass ever replaces rather than supplements the token
// pass, these are what catch it.
const STILL_MATCHES = [
  ["B01", "i love blue dream",              "Blue-Dream"],
  ["B02", "got any northern lights",        "Northern-Lights"],
  ["B03", "sour diesel is my favorite",     "Sour-Diesel"],
  ["B04", "how about og kush",              "Og-Kush"],
];

for (const [id, message, name] of STILL_MATCHES) {
  assert.ok(
    containsWholeWord(message, name),
    `${id}: existing match regressed — "${message}" / "${name}"`
  );
}

// ── C: false positives. Test this hardest. ──
// The joined pass is the risky half; without boundary anchoring it
// reintroduces exactly the substring bug the whole-word rule prevents.
const MUST_NOT_MATCH = [
  ["C01", "that was a good idea",                    "Goo"],
  ["C02", "i work in biochemssisterhood research",   "Chems-Sister"],
  ["C03", "the whitewashing of cannabis history",    "White-Kush"],
  ["C04", "bluedreaming about vacation",             "Blue-Dream"],
  ["C05", "my longbottomless coffee",                "Longbottom-Leaf"],
  ["C06", "haze of confusion",                       "Thai-Haze"],
];

for (const [id, message, name] of MUST_NOT_MATCH) {
  assert.ok(
    !containsWholeWord(message, name),
    `${id}: FALSE POSITIVE — "${message}" must not match "${name}"`
  );
}

// ── D: contract guards. ──
for (const junk of [undefined, null, "", "   ", 12345, {}, []]) {
  assert.strictEqual(
    containsWholeWord(junk, "Blue-Dream"), false,
    `D01: junk haystack must not match — ${JSON.stringify(junk)}`
  );
  assert.strictEqual(
    containsWholeWord("i love blue dream", junk), false,
    `D02: junk needle must not match — ${JSON.stringify(junk)}`
  );
}

// D03: the joined pass declines short needles rather than guessing.
assert.strictEqual(
  containsWholeWord("that was a good idea", "Goo"), false,
  "D03: short joined needles must not fire"
);

// ── E: every name used above really is in the dataset, spelled exactly. ──
// Without this, a typo in a name turns a false-positive case green for the
// wrong reason and a split/join case red for the wrong reason.
const DATASET_NAMES = new Set(
  loadDataFile("strains.json").map((s) => String(s.Strain || "").trim())
);
const USED = new Set(
  [...SPLIT_JOIN, ...STILL_MATCHES, ...MUST_NOT_MATCH].map(([, , name]) => name)
);
for (const name of USED) {
  assert.ok(
    DATASET_NAMES.has(name),
    `E01: "${name}" is not in data/strains.json — a name that isn't in the file makes this harness meaningless`
  );
}

// ═══════════════════════════════════════════════════════════════════
// PART F — ADDENDUM C2. Strain resolution must survive the turn.
// ═══════════════════════════════════════════════════════════════════
//
// The trace, verbatim. Brain-Candy IS in strains.json — Insanity Strains,
// The Loops x White Widow x Northern Lights.
//
//   Turn 1  "Have you heard of brain candy"  -> accurate, grounded answer
//   Turn 2  "What's it lineage"              -> "brain candy's not ringing
//                                               anything in the database"
//   Turn 3  "Yeah it is check again"         -> "I already checked"
//
// It never checked. Retrieval runs per message; turn 2 has no strain name in
// it, so nothing was looked up, and the model reported an empty context block
// as absence from the database. Turn 3 then defended the position.
//
// Same fix shape as the post-crisis window: a pure function over history.

const {
  searchStrains: search,
  lastResolvedStrain,
  lastStrainQuery,
  isStrainFollowUp,
  wantsRecheck,
  formatLookupState,
  asksAboutAStrain,
} = await import("../lib/strainSearch.js");

let fChecks = 0;
function fCheck(fn) { fChecks++; fn(); }

// ── F0: the retrieval bug underneath it. ──
// "have you heard of X" — the single most common shape of strain question in
// the app — was dragging in Haze strains, because `have` is one edit from
// `haze` and both clear the 4-character fuzzy bar. On this very question that
// put two strangers in the context block ahead of the right record.
{
  const hits = search("Have you heard of brain candy").map((s) => s.strain_name);
  fCheck(() => assert.strictEqual(
    hits[0], "Brain-Candy",
    `F0: Brain-Candy must be the top card, got ${JSON.stringify(hits)}`
  ));
  fCheck(() => assert.ok(
    !hits.some((n) => /haze/i.test(n)),
    `F0: "have" must not fuzzy-match "Haze", got ${JSON.stringify(hits)}`
  ));
  // An exact spelling still matches exactly — the guard blocks the fuzzy path
  // only, and blocking real Haze questions would be a worse bug than the one
  // being fixed.
  fCheck(() => assert.ok(
    search("what about purple haze").some((s) => /haze/i.test(s.strain_name)),
    "F0: an exact 'haze' must still retrieve Haze strains"
  ));
}

// ── F1 (A15): the follow-up carries the strain. ──
{
  const history = [
    { role: "user", content: "Have you heard of brain candy" },
    { role: "assistant", content: "yeah man, balanced hybrid, sweet one" },
  ];

  fCheck(() => assert.strictEqual(
    isStrainFollowUp("What's it lineage"), true,
    "F1: 'What's it lineage' is a follow-up"
  ));
  fCheck(() => assert.strictEqual(
    search("What's it lineage").length, 0,
    "F1: ...and on its own it resolves nothing, which is the whole problem"
  ));

  const carry = lastResolvedStrain(history);
  fCheck(() => assert.ok(carry, "F1: the thread's resolved strain must be recoverable"));
  fCheck(() => assert.strictEqual(
    carry.strains[0].strain_name, "Brain-Candy",
    "F1: and it must be Brain-Candy"
  ));
  // The lineage the model claimed did not exist is in the record it had
  // already quoted from.
  fCheck(() => assert.ok(
    /white widow/i.test(carry.strains[0].description),
    "F1: the carried record must contain the lineage that was denied"
  ));
}

// ── F2 (A16): "check again" produces a check. ──
{
  const history = [
    { role: "user", content: "Have you heard of brain candy" },
    { role: "assistant", content: "yeah, that's a real one" },
    { role: "user", content: "What's it lineage" },
    { role: "assistant", content: "I don't actually know that one" },
  ];

  fCheck(() => assert.strictEqual(
    wantsRecheck("Yeah it is check again"), true,
    "F2: 'Yeah it is check again' asks for another look"
  ));
  // The re-check must run against the turn that had the NAME in it. Re-running
  // against "What's it lineage" would search for nothing and call that a
  // second check — which is precisely the lie "I already checked" told.
  fCheck(() => assert.strictEqual(
    lastStrainQuery(history), "Have you heard of brain candy",
    "F2: the re-check targets the turn that named a strain, not the bare follow-up"
  ));
  fCheck(() => assert.strictEqual(
    search(lastStrainQuery(history))[0].strain_name, "Brain-Candy",
    "F2: and re-running it finds the record"
  ));

  // A thread with no strain in it has nothing to re-check, so an ordinary
  // "try again" cannot fire the path.
  fCheck(() => assert.strictEqual(
    lastStrainQuery([
      { role: "user", content: "my landlord still hasn't fixed the sink" },
      { role: "assistant", content: "that's been a while now" },
    ]),
    null,
    "F2: no prior strain query means no re-check target"
  ));
}

// ── F3 (A17): absence of a query is not evidence of absence. ──
// Three states were collapsing into one empty context block. Only `miss`
// licenses a claim that something isn't in the database.
{
  const hit = formatLookupState("hit", { carried: true });
  const miss = formatLookupState("miss");
  const none = formatLookupState("not_attempted");

  fCheck(() => assert.ok(
    /not in the database|isn't in the database|not.*in the database/i.test(none) &&
    /do not say|do NOT say/i.test(none),
    "F3: the not-attempted block must forbid claiming absence"
  ));
  fCheck(() => assert.ok(
    /ask which strain/i.test(none),
    "F3: ...and must say what to do instead"
  ));
  fCheck(() => assert.ok(
    /you do not know this strain/i.test(miss),
    "F3: a real miss may still be reported plainly"
  ));
  // "I already checked" is the turn-3 lie, so the not-attempted block names it
  // as forbidden. Assert it appears there ONLY as a prohibition, and nowhere
  // in the miss block at all.
  fCheck(() => assert.ok(
    /do not say[\s\S]*already checked/i.test(none),
    "F3: the not-attempted block must forbid 'I already checked' by name"
  ));
  fCheck(() => assert.ok(
    !/already checked/i.test(miss),
    "F3: and the miss block must not mention it"
  ));
  fCheck(() => assert.ok(
    /carried forward/i.test(hit) && /do not ask which one/i.test(hit),
    "F3: a carried hit must tell the model not to re-ask for the strain"
  ));
  fCheck(() => assert.ok(
    /looked again/i.test(formatLookupState("miss", { rechecked: true })),
    "F3: a re-checked miss must say it actually looked"
  ));
  fCheck(() => assert.strictEqual(
    formatLookupState("hit"), "",
    "F3: an ordinary fresh hit adds nothing — the record speaks for itself"
  ));
}

// ── F4: the follow-up gate does not fire on ordinary conversation. ──
// A false positive here staples a strain card to small talk, which is the
// failure plant.js spends a paragraph on ("you don't have to talk weed every
// message").
for (const t of [
  "how's it going",
  "hey man what up",
  "thanks bro",
  "i had a rough day at work",
  "it was fine i guess",
  "yeah that one was good",
]) {
  fCheck(() => assert.strictEqual(
    isStrainFollowUp(t), false,
    `F4: "${t}" must not read as a strain follow-up`
  ));
}
for (const t of ["What's it lineage", "whats the flavor", "lineage?", "is it indica or sativa"]) {
  fCheck(() => assert.strictEqual(
    isStrainFollowUp(t), true,
    `F4: "${t}" must read as a strain follow-up`
  ));
}
// asksAboutAStrain moved here from chat-send.js; make sure it still gates.
fCheck(() => assert.strictEqual(asksAboutAStrain("hey what's up"), false, "F4: greeting is not a strain ask"));
fCheck(() => assert.strictEqual(asksAboutAStrain("heard of blue dream?"), true, "F4: 'heard of' is"));

// ── Misspelled keys stay fixed (migration 014) ──────────────────────
//
// Five keys were renamed in one pass because renaming is an app change:
// liked_strains and bot_usage.recent_strains store strain names as STRINGS,
// so each old spelling that comes back orphans the rows pointing at it.
// A regenerated strains.json is the way it would come back, and it would come
// back silently — the site would just start showing "Blue Champange" again.
const RENAMED = [
  ["Afgahni-Bullrider", "Afghani-Bullrider"],
  ["Blue-Champange", "Blue-Champagne"],
  ["Sour-Chees", "Sour-Cheese"],
  ["Herojuana", "Herijuana"],
  ["El-Jeffe", "El-Jefe"],
];
{
  const { loadDataFile } = await import("../lib/dataFile.js");
  const all = loadDataFile("strains.json");
  const names = new Set(all.map((r) => String(r.Strain || "").trim()));

  for (const [wrong, right] of RENAMED) {
    assert(!names.has(wrong), `R1: "${wrong}" is back in strains.json — see migration 014`);
    assert(names.has(right), `R2: "${right}" is missing from strains.json`);
  }

  // The same typo inside another record's prose. Anesthesia's description
  // names this strain, and a file that calls it Herijuana in one place and
  // Herojuana in another disagrees with itself.
  const stillWrong = all.filter((r) =>
    RENAMED.some(([wrong]) => String(r.Description || "").includes(wrong))
  );
  assert.equal(
    stillWrong.length,
    0,
    `R3: old spellings left in descriptions of: ${stillWrong.map((r) => r.Strain).join(", ")}`
  );
}

// ── Sibilant folding: the z-for-s spelling the industry runs on ─────
//
// REPORTED: /strain skittles answered "never heard of that one" and handed
// over an unrelated strain, about one of the better known names in the file.
// Zkittlez is two edits from "skittles" — 0.75, under the 0.84 bar — because
// swapping s for z is a naming convention here, not a typo. Zour Apple,
// Zweet Tooth, Runtz, and 138 names in all carry a z.
{
  const { suggestStrainCorrection, closestStrainName, resolveStrainName } = await import("../lib/strainSearch.js");

  // Since Dec 6 "skittles" is an alias (data/strain-aliases.json): it resolves
  // straight to Zkittlez, so there is nothing to correct.
  for (const typed of ["skittles", "skittlez"]) {
    assert.equal(resolveStrainName(typed)?.strain_name, "Zkittlez", `Z0: "${typed}" resolves to Zkittlez through the alias`);
    assert.equal(suggestStrainCorrection(typed, { intent: true }), null, `Z0: "${typed}" is an alias, not a misspelling`);
  }
  for (const [typed, want] of [
    ["zour apple", "Sour-Apple"],
  ]) {
    // /strain inputs are strain questions by construction: intent is given.
    const hit = suggestStrainCorrection(typed, { intent: true });
    assert(hit, `Z1: "${typed}" must resolve to a correction, got none`);
    assert.equal(hit.suggestion, want, `Z2: "${typed}" should suggest ${want}, got ${hit.suggestion}`);
  }

  // A correctly-typed name is still never "corrected" into something else.
  for (const typed of ["zkittlez", "blue dream", "sour diesel", "gelato", "runtz"]) {
    assert.equal(
      suggestStrainCorrection(typed, { intent: true }),
      null,
      `Z3: "${typed}" is already a real name and must not be corrected`
    );
  }

  // THE SAFETY PROPERTY, re-derived rather than trusted: folding z to s must
  // never make two DIFFERENT strains look like each other. If a future
  // strains.json breaks this, the fold stops being safe and this fails.
  const { loadDataFile } = await import("../lib/dataFile.js");
  const names = [...new Set(
    loadDataFile("strains.json").map((r) => String(r.Strain || "").trim()).filter(Boolean)
  )];
  const folded = new Map();
  for (const n of names) {
    const key = n.toLowerCase().replace(/[^a-z0-9]+/g, "").replace(/z/g, "s");
    if (!folded.has(key)) folded.set(key, []);
    folded.get(key).push(n);
  }
  const collisions = [...folded.values()].filter((v) => v.length > 1);
  assert.equal(
    collisions.length,
    0,
    `Z4: folding z to s collides these distinct strains, so it is no longer safe: ${JSON.stringify(collisions.slice(0, 5))}`
  );

  // And the fold must not drag an unrelated name into range.
  assert.equal(closestStrainName("qqzzxx"), null, "Z5: nonsense must still match nothing");
}

// ── G: strain intent (Dec 6, testitall) ─────────────────────────────
// Ordinary messages pulled strain cards nobody asked for, and the model then
// talked about them as if the person had named them. A whole name can match
// anywhere; anything looser needs the message to be about a strain.
let gChecks = 0;
{
  const { searchStrains, suggestStrainCorrection, resolveStrainName, resolveExactName, formatStrainContext } =
    await import("../lib/strainSearch.js");
  const names = (m) => searchStrains(m).map((s) => s.strain_name);

  for (const [id, msg] of [
    ["G01", "hey, just got back from work. long day on the forklift"],   // was Kong, Hong-Kong
    ["G02", "i've got a carbon filter but i think it's undersized"],     // was Think-Different
    ["G03", "humidity has been sitting around 60% during lights on"],    // was Thai-Lights, Blue-Lights, ...
    ["G04", "my grandma used to make cookies"],                          // was Grandmas-Sugar-Cookies, Wookies
    ["G05", "i had a dream last night"],                                 // was three Dream strains
    ["G06", "my next run is going to be all blue"],                      // was Blues
    ["G07", "i'm naming the mother plant Grandma Stone"],                // was Mother-Of-Berries, Robert-Plant, ...
    ["G08", "random question, do you think trimming wet or dry is better?"], // was Or (a strain named "Or")
    ["G09", "long day on the forklift"],
    ["G10", "i think it's undersized"],
    ["G11", "humidity during lights on"],
  ]) {
    gChecks++;
    assert.deepEqual(names(msg), [], `${id}: "${msg}" must match no strain, got ${JSON.stringify(names(msg))}`);
    gChecks++;
    assert.equal(suggestStrainCorrection(msg), null, `${id}: "${msg}" must not suggest a spelling fix`);
  }

  for (const [id, msg, want] of [
    ["G20", "have you tried Fruity Loops", "Fruit-Loops"],   // alias (Mike: didn't resolve on live)
    ["G21", "is Grandmas Batch good", "Grandmas-Batch"],
    ["G22", "growing blue dream", "Blue-Dream"],
    ["G23", "have you heard of skittles", "Zkittlez"],       // intent-only alias
    ["G24", "is skittles any good", "Zkittlez"],
    ["G25", "fruity loops", "Fruit-Loops"],                  // an alias counts as the full name, intent or not
    ["G26", "have you tried Grandma's Batch", "Grandmas-Batch"],
    ["G27", "how's Or as a strain", "Or"],                   // a common-word single name, with intent
    ["G28", "hawaiian thunder fuck", "Hawaiian-Thunder-Fuck"], // the longer exact name leads
  ]) {
    gChecks++;
    const got = names(msg);
    assert.equal(got[0], want, `${id}: "${msg}" should lead with ${want}, got ${JSON.stringify(got)}`);
  }

  // skittles the candy is not a strain question.
  gChecks++;
  assert.deepEqual(names("my kid wants skittles from the store"), [], "G30: 'skittles' without strain intent matches nothing");
  // Typos and single words of a name still work when they ARE asking.
  gChecks++;
  assert.ok(names("have you tried cali mist").includes("Kali-Mist"), "G31: a typo still resolves with strain intent");
  gChecks++;
  assert.ok(suggestStrainCorrection("have you tried cali mist")?.suggestion === "Kali-Mist", "G32: the spelling fix still fires with intent");
  // A single common word of a longer name is never enough, even with intent.
  gChecks++;
  assert.deepEqual(names("what strain has lights in the name"), [], "G33: 'lights' alone is not Thai-Lights, even when asking");

  // The strict resolvers (saves, /strain) know the aliases.
  for (const [say, want] of [["fruity loops", "Fruit-Loops"], ["Fruity Loops", "Fruit-Loops"], ["skittles", "Zkittlez"], ["grandmas batch", "Grandmas-Batch"]]) {
    gChecks++;
    assert.equal(resolveStrainName(say)?.strain_name, want, `G40: resolveStrainName("${say}") -> ${want}`);
    gChecks++;
    assert.equal(resolveExactName(say)?.strain_name, want, `G41: resolveExactName("${say}") -> ${want}`);
  }

  // Every alias points at a real strain, spelled exactly.
  const aliases = loadDataFile("strain-aliases.json");
  const real = new Set(loadDataFile("strains.json").map((r) => String(r.Strain || "").trim()));
  for (const [say, name] of Object.entries(aliases.aliases)) {
    gChecks++;
    assert.ok(real.has(name), `G50: alias "${say}" points at "${name}", which is not in strains.json`);
    gChecks++;
    assert.equal(say, say.toLowerCase().replace(/'/g, "").replace(/[^a-z0-9]+/g, " ").trim(), `G51: alias key "${say}" must be lowercase words only`);
  }
  for (const k of aliases.intent_only) {
    gChecks++;
    assert.ok(k in aliases.aliases, `G52: intent_only "${k}" is not an alias`);
  }

  // The chat block: framed as lookup results, names as people say them, no rating unless asked.
  const bd = searchStrains("growing blue dream");
  const chatBlock = formatStrainContext(bd, null, { chat: true, message: "growing blue dream" });
  gChecks++;
  assert.ok(chatBlock.includes("NOT necessarily mention") && chatBlock.includes("never say they mentioned"), "G60: the chat block says the user did not necessarily mention these");
  gChecks++;
  assert.ok(chatBlock.includes("Blue Dream (hybrid)") && !chatBlock.includes("Blue-Dream"), "G61: names written the way people say them");
  gChecks++;
  assert.ok(!chatBlock.includes("Community rating"), "G62: no rating unless they asked");
  gChecks++;
  assert.ok(formatStrainContext(bd, null, { chat: true, message: "what's blue dream rated" }).includes("Community rating"), "G63: the rating when they ask");
}

console.log(
  `strain-match-check: OK — ${SPLIT_JOIN.length} split/join cases, ` +
  `${fChecks} Addendum C2 assertions, ${gChecks} strain-intent assertions, ` +
  `${STILL_MATCHES.length} regression cases, ${MUST_NOT_MATCH.length} false-positive cases, ` +
  `${USED.size} names confirmed present in strains.json, ` +
  `${RENAMED.length} renamed keys held, ` +
  `sibilant folding held across ${new Set(loadDataFile('strains.json').map((r) => String(r.Strain || '').trim())).size} names`
);
