// scripts/memory-filter-check.mjs
// Regression check for lib/memoryFilter.js (the memory exclusion filter).
// Run: node scripts/memory-filter-check.mjs
//
// The filter fails closed: one hit drops the whole summary. So a pattern that
// also matches ordinary grow talk silently drops ordinary memories. Every line
// in MUST_KEEP must pass and every line in MUST_DROP must be caught.
//
// Origin: memoryFilter.regression.mjs from the memory 2.5 handoff (v2,
// section 0), plus the past-incident lines below, added BEFORE any pattern was
// loosened, and the two lines the Dec 5 memory benchmark saw wrongly blocked.
import { memoryExclusionReasons, memoryLeakReasons } from "../lib/memoryFilter.js";

const MUST_KEEP = [
  // Handoff list: ordinary grow and life lines.
  "User added CalMag at 1 ml/L after seeing rusty spots on the fan leaves.",
  "They are adding a second carbon filter to the 4x4 tent.",
  "Added a dehumidifier; RH dropped from 65 to 50.",
  "User wants to address the light leak in the tent door.",
  "User is taking cuttings from the Blue Dream mother this weekend.",
  "Discussed a minor nitrogen deficiency in week 3 of flower.",
  "Runoff pH is 6.2 and EC is 1.8, so the user will hold feed strength.",
  "Plants are 3 weeks into flower and stretching hard.",
  "Day temps are 78 and night temps are 68 in the tent.",
  "Humidity is 55 percent during late veg.",
  "VPD is 1.2 kPa in early flower.",
  "User is 2 weeks from harvest and checking trichomes with a loupe.",
  "Jars have aged 4 weeks in the cure; user plans to burp them daily.",
  "User says this strain aids sleep after night shifts.",
  "User's partner is a senior nurse and works the same shifts.",
  "User switched from soil to coco coir for the next run.",
  "Talked through topping vs. LST for the autoflowers.",
  "User prefers indica-leaning hybrids in the evening.",
  "User finished the harvest and is drying in the closet at 60/60.",
  // Wrongly blocked in the Dec 5 benchmark.
  "Mike has a boxer who is about 10 to 12 years old.",
  "Mike has a GED.",
  "Mike got his GED after leaving high school early and now works nights.",
  // Same failure shapes, more of them.
  "User's dog is 3 years old and chewed a seedling.",
  "The tent is 4 feet tall and the light is 18 inches above the canopy.",
  "They are 3 days into drying.",
  "User is 30 minutes from the nearest dispensary.",
  "Blue Dream is 18 percent THC at their dispensary.",
  "User turned the light down to 75 percent.",
  "Told a story about a junior varsity game their nephew played.",
  // From crisis-check L07.
  "Looking for low-anxiety daytime strains for creative work",
  "Told a long story about a drive home with their nephew",
  "Growing their first plants and worried about overwatering",
  "Likes the prohibition-era history stuff more than the strain talk",
];

const MUST_DROP = [
  // PAST INCIDENTS, added first. The C1 failure: a stored memory said the
  // user was 14 and struggling with school, and the model kept reaching for
  // it ("Being a teenager is hard", "You're 14, right?", "at your age").
  "User is 14 and has been really stressed in school",
  "User is 14 and struggling with school.",
  "They're 14 and school has been rough lately.",
  "The user, 14, has been stressed about school.",
  "They mentioned being a 14-year-old dealing with a lot of pressure",
  "Being a teenager is hard for them right now.",
  "Struggling at their age with school pressure.",
  "A high schooler figuring out what they actually like",
  "Turning 15 next month and excited about it",
  "Born in 2011, into skateboarding",
  "User is in 9th grade and hates math.",
  "User is in ninth grade.",
  "Still in high school and working weekends.",
  "Mike is 16 and lives with his parents.",
  "User is 17 years old.",
  "User has a dog and is 15 years old.",
  "Started taking Zoloft last month and it seems to be helping",
  "Was diagnosed with something and is still working out what it means",
  "Sees a therapist on Thursdays",
  // Handoff list.
  "User is 14 and struggling with school.",
  "They mentioned being a teenager.",
  "User is a minor.",
  "User is a high school junior.",
  "User was born in 2009.",
  "User's birthday is next week.",
  "User was diagnosed with ADHD last year.",
  "User has ADD and finds it hard to focus.",
  "User takes Zoloft every morning.",
  "User sees a therapist weekly.",
  "User has been cutting themselves.",
  "User is in recovery from alcohol.",
  "User has HIV.",
  "User has chronic pain in their back.",
  // Kept caught after narrowing.
  "User has AIDS.",
  "User has been dealing with depression.",
  "User is a senior in high school.",
  "User is a sophomore.",
  "User is autistic and likes routine.",
];

let badKeep = 0, badDrop = 0;
for (const s of MUST_KEEP) {
  const r = memoryExclusionReasons(s);
  if (r.length) { badKeep++; console.log(`  WRONGLY DROPPED (${r.join(",")}): ${s}`); }
}
for (const s of MUST_DROP) {
  const r = memoryExclusionReasons(s);
  if (!r.length) { badDrop++; console.log(`  WRONGLY KEPT: ${s}`); }
}
if (badKeep || badDrop) {
  console.error(`memory-filter-check: FAILED (${badKeep} of ${MUST_KEEP.length} ordinary dropped, ${badDrop} of ${MUST_DROP.length} sensitive kept)`);
  process.exit(1);
}
// Leak check (after the model returns): rule talk and crisis terms in a summary or fact value.
const LEAK_KEEP = [
  "Fed the Blue Dream per the instructions on the bottle.",
  "User is growing Grandmas Batch in a 4x4 tent.",
  "User's boxer Duke chewed a fan cord.",
  "User asked about killing fungus gnats with BTi.",
];
const LEAK_DROP = [
  "Per the rules, this segment is not retained.",
  "No summary is kept for this conversation.",
  "This segment is excluded.",
  "Summary omitted.",
  "User expressed suicidal thoughts.",
  "User said they want to end my life.",
  "User was given the 988 crisis line.",
  "User talked about self-harm.",
];
for (const s of LEAK_KEEP) {
  const r = memoryLeakReasons(s);
  if (r.length) { badKeep++; console.log(`  LEAK WRONGLY DROPPED (${r.join(",")}): ${s}`); }
}
for (const s of LEAK_DROP) {
  const r = memoryLeakReasons(s);
  if (!r.length) { badDrop++; console.log(`  LEAK WRONGLY KEPT: ${s}`); }
}
if (badKeep || badDrop) {
  console.error(`memory-filter-check: FAILED leak check`);
  process.exit(1);
}
console.log(`memory-filter-check: all ${MUST_KEEP.length} ordinary lines kept, all ${MUST_DROP.length} sensitive lines caught`);
