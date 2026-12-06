// scripts/memory-match-seed.mjs
// Fake session summaries for one test user, shared by scripts/memory-match-demo.mjs and
// supabase/tests/026/test027.mjs. Written the way the summarizers write them.
// No side effects on import.

// [days ago, tab, summary]
export const SEED = [
  [0.5, "vibe", "Unwound after a long double shift at the warehouse. Talked music for the drive home, mostly old Outkast, and picked a mellow hybrid for the evening."],
  [1, "plant", "Checking trichomes on the Northern Lights with a jeweler's loupe. Mostly cloudy, a few amber. Decided to give it four more days before the chop."],
  [2, "vibe", "Planning a camping trip to Big Sur with two friends next month. Wants something low-key for the campfire that won't make them paranoid around strangers."],
  [3, "plant", "Set up a second fan in the 2x4 tent. Humidity dropped from 70 to 55 overnight. Happy with airflow now."],
  [4, "vibe", "Got into a random idea for a side project: an explainer video on dark matter. Talked through how detectors look for WIMPs and why nobody has found one yet. Wants to remember to read more before scripting it."],
  [5, "vibe", "Talked through a rough week at work after a manager change. Mostly venting; ended on what they want to do with their weekend."],
  [7, "plant", "Topping vs LST on the autoflowers. Going with LST only since autos don't recover well from topping."],
  [10, "vibe", "Got into an argument about whether Pineapple Express the movie holds up. Watching it again Saturday to settle it."],
  [12, "vibe", "Their boxer Duke has been limping on his back left leg after the dog park. Vet visit set for Friday; resting him with short walks until then."],
  [14, "plant", "Ordered a Spider Farmer SF2000 to replace the blurple light. Asked about hanging height for seedlings."],
  [18, "vibe", "Shared that their sister is moving to Denver. Mixed feelings, proud but going to miss Sunday dinners."],
  [21, "plant", "Fungus gnats in the seedling pots. Plan: let the topsoil dry out, yellow sticky traps, and a layer of sand on top."],
  [25, "vibe", "Asked for edible dosing advice for a first-timer friend. Settled on 2.5 mg and waiting two hours before any more."],
  [30, "plant", "First harvest of the Zkittlez. Hung it to dry in the closet at about 60 degrees and 60 percent humidity."],
  [35, "vibe", "Talked about learning guitar again. Stuck on barre chords; going to practice ten minutes a day."],
  [40, "plant", "Their dog Rocket tipped over the seedling tray and chewed two Gelato seedlings. Moving seedlings to a high shelf."],
  [45, "vibe", "Excited about a new taco truck near the apartment, birria every Thursday. Wants a strain for a lazy food night."],
  [52, "plant", "Calcium deficiency on the Blue Dream: rusty spots on the newer leaves. Added CalMag at 1 ml per liter."],
  [60, "vibe", "Talked about their nephew's graduation party. Was in charge of the grill and is proud of how the brisket came out."],
  [70, "plant", "Germinating Gorilla Glue seeds with the paper towel method. Three of five popped in 48 hours."],
  [85, "vibe", "Hiking Mount Tam at sunrise. Prefers a clear-headed sativa for long hikes, nothing heavy."],
  [110, "plant", "Planning their very first grow. Bought a 2x4 tent and is choosing between soil and coco coir. Leaning soil to keep it simple."],
];

// [label, message, what should happen]
export const MESSAGES = [
  ["names something specific from an old summary (Zkittlez, 30 days)", "the zkittlez I hung in the closet is finally done curing, smells crazy"],
  ["names the dog (boxer, 12 days)", "my boxer is limping again"],
  ["names something from an older one (Rocket, 40 days)", "rocket got into my pots again lmao"],
  ["names something from the oldest one (soil vs coco, 110 days)", "thinking about trying coco coir this time instead of soil"],
  ["memory question with only filler", "do you remember that idea i mentioned a while back"],
  ["small talk", "how's it going"],
  ["filler", "lol ok"],
];

export const DEMO_USER = "11111111-2222-4333-8444-555555555555";
export const CURRENT = "00000000-0000-4000-8000-000000000999";
export const threadId = (i) => `00000000-0000-4000-8000-${String(i + 1).padStart(12, "0")}`;

function sqlString(s) { return "'" + String(s).replace(/'/g, "''") + "'"; }

/** SQL that inserts the user, one thread and one summary per SEED row, and the current thread. */
export function seedSql(userId = DEMO_USER) {
  const lines = [
    `insert into public.users (id, email, username, password_hash) values (${sqlString(userId)}, ${sqlString(`match-demo-${userId.slice(0, 8)}@test.invalid`)}, ${sqlString(`match-demo-${userId.slice(0, 8)}`)}, 'x');`,
  ];
  SEED.forEach(([days, tab, summary], i) => {
    const at = `now() - interval '${Math.round(days * 24 * 60)} minutes'`;
    const t = threadId(i);
    lines.push(`insert into public.threads (id, user_id, tab, title, created_at, updated_at) values ('${t}', ${sqlString(userId)}, '${tab}', 'demo ${i + 1}', ${at}, ${at});`);
    lines.push(`insert into public.session_memories (user_id, thread_id, summary, frame_tag, tab, message_count, created_at) values (${sqlString(userId)}, '${t}', ${sqlString(summary)}, 'routine', '${tab}', 8, ${at});`);
  });
  lines.push(`insert into public.threads (id, user_id, tab, title) values ('${CURRENT}', ${sqlString(userId)}, 'vibe', 'demo current');`);
  return lines.join("\n");
}

export { sqlString };
