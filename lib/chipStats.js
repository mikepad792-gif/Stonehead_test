// lib/chipStats.js
// Anonymous counts for the suggestion chips on the empty chat screen
// (src/chipPool.js, migration 031). For each Pacific day, tab and chip text it
// counts how often the chip was shown, picked, and replied to after. No user
// or thread id goes into a count.
//
//   shown    The app sends the chips that were on the empty screen with the
//            first message of a new thread (shown_chips). Each one counts.
//   picked   A tapped chip sends its own text as the message, with from_chip.
//            Once per thread: the chip is kept as threads.started_chip.
//   replied  The next user message in a thread a chip started. Once per
//            thread (threads.chip_replied).
//
// Only texts that are in src/chipPool.js for the thread's tab count, so junk
// can't make rows. A message only counts as picked when it is the chip's own
// text, so a typed message never does. chat-send calls recordChips() after
// both messages are stored, and not on a safety turn. Nothing here reaches the
// prompt or the reply.
//
// Until migration 031 is applied, the first failing call is logged, and chip
// counts are skipped for the next 10 minutes before being tried again. The
// chat never waits on a count or fails because of one.

import { VIBE, PLANT, pickChips } from "../src/chipPool.js";

const POOLS = {
  vibe: new Set(VIBE.map((c) => c.text)),
  plant: new Set(Object.values(PLANT).flatMap((group) => group.items)),
};
// How many chips the empty screen shows on each tab. A list longer than that
// isn't the screen, so only the first that many count.
const ON_SCREEN = Object.fromEntries(Object.keys(POOLS).map((tab) => [tab, pickChips(tab).length]));

export function isPoolChip(tab, text) {
  return typeof text === "string" && Boolean(POOLS[tab]?.has(text));
}

// What a new thread's first message counts, from the request alone.
//   shownChips  the request's shown_chips (anything; non-pool entries dropped)
//   fromChip    the request's from_chip
//   message     the message as sent, trimmed
export function firstMessageChips({ tab, shownChips, fromChip, message }) {
  const shown = Array.isArray(shownChips)
    ? [...new Set(shownChips.filter((text) => isPoolChip(tab, text)))].slice(0, ON_SCREEN[tab] || 0)
    : [];
  const picked = isPoolChip(tab, fromChip) && fromChip === message ? fromChip : null;
  return { shown, picked };
}

const MISSING_RETRY_MS = 10 * 60 * 1000;
let missingUntil = 0;

// Counts one stored turn. Never throws.
//   firstMessage  the thread had no messages before this one
//   startedChip, chipReplied  the thread's started_chip and chip_replied as
//                 chat-send read them (undefined before 031)
export async function recordChips(db, { threadId, tab, firstMessage, startedChip, chipReplied, shownChips, fromChip, message }) {
  if (Date.now() < missingUntil) return;
  // A later message only counts in a thread a chip started, until its reply is
  // counted: skip the write everywhere else.
  if (!firstMessage && (!startedChip || chipReplied)) return;
  try {
    if (firstMessage) {
      const { shown, picked } = firstMessageChips({ tab, shownChips, fromChip, message });
      await Promise.all([
        ...shown.map((chip) => bump(db, tab, chip, "shown")),
        picked ? countPick(db, threadId, tab, picked) : null,
      ]);
    } else {
      await countReply(db, threadId);
    }
  } catch (e) {
    console.error("chip count failed (non-blocking):", e.message);
  }
}

// started_chip is written only while it's empty, so a first message sent twice
// counts its pick once.
async function countPick(db, threadId, tab, chip) {
  const { data, error } = await db
    .from("threads")
    .update({ started_chip: chip })
    .eq("id", threadId)
    .is("started_chip", null)
    .select("id");
  if (failed(error, "picked")) return;
  if (data?.length) await bump(db, tab, chip, "picked");
}

// chip_replied flips once, here, so the reply counts once even if two messages
// race past the check above. The chip is checked against the pool again in
// case it has left it since.
async function countReply(db, threadId) {
  const { data, error } = await db
    .from("threads")
    .update({ chip_replied: true })
    .eq("id", threadId)
    .eq("chip_replied", false)
    .not("started_chip", "is", null)
    .select("tab, started_chip");
  if (failed(error, "replied")) return;
  const row = data?.[0];
  if (row && isPoolChip(row.tab, row.started_chip)) await bump(db, row.tab, row.started_chip, "replied");
}

async function bump(db, tab, chip, field) {
  const { error } = await db.rpc("bump_chip", { p_tab: tab, p_chip: chip, p_field: field });
  failed(error, field);
}

// Logs an error and says whether there was one. A missing table, column or
// function means 031 isn't applied: skip counts for a while instead of failing
// on every message.
function failed(error, what) {
  if (!error) {
    missingUntil = 0;
    return false;
  }
  if (isMissingSchema(error)) {
    missingUntil = Date.now() + MISSING_RETRY_MS;
    console.warn("chip counts skipped for 10 minutes (migration 031 not applied?):", error.message);
  } else {
    console.error(`chip count (${what}) failed (non-blocking):`, error.message);
  }
  return true;
}

// bump_chip's own refusals (an unknown tab, say) are errors, not a missing schema.
const MISSING_CODES = ["PGRST202", "PGRST204", "PGRST205", "42703", "42883", "42P01"];
function isMissingSchema(error) {
  if (MISSING_CODES.includes(error?.code)) return true;
  const msg = String(error?.message || "");
  return /could not find|does not exist/i.test(msg) && /bump_chip|chip_stats|started_chip|chip_replied/.test(msg);
}
