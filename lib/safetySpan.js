// lib/safetySpan.js
// StoneHead — which stretch of a thread memory leaves out around a crisis (memory 2.5)
//
// Before this, a segment holding any crisis reply closed empty. In a long thread that erased
// unrelated conversation before and after the crisis. Now only the crisis span is left out:
//
//   the span    from 3 user turns before the first flagged turn (the lead-up: thread 19c23951's
//               hints read as nothing to any detector) through the turn where the post-crisis
//               window releases, and StoneHead's reply to it. It closes with no summary and no
//               facts (save_segment with a null summary), status closed_safety.
//   before it   closes as soon as the span starts, and is summarized normally.
//   after it    the next messages start a new segment, summarized normally.
//
// A turn is flagged by its labels (messages.safety_tier / safety_mode, migration 030, written by
// chat-send from detectCrisis) OR by the text checks the writer always ran: the crisis and
// substance detectors on the person's turns, and StoneHead's reply. When they disagree, the
// stretch is left out.
//
// One exception. StoneHead checked in on his own, with no 988 or other resource ("if it ever
// starts feeling like more than tired... a doctor or a crisis line"), no user turn fired, and
// their next message clearly turns it down ("nah, i'm not in that kind of place"). That is not a
// crisis: only the check-in, their answer and one message on each side are dropped, and the
// segment is kept.
//
// Pure functions: no I/O, no detectors imported. The writer (lib/segmentMemory.js) passes the
// text check in and does the saving.

/** User turns before the first flagged turn that go with the span. */
export const LEAD_UP_USER_TURNS = 3;

/**
 * While a thread is still active, the last user turns stay out of a segment closed at 40
 * messages: if the next turn is a crisis, they are its lead-up.
 */
export const HOLDBACK_USER_TURNS = 3;

// ─── Labels ─────────────────────────────────────────────────────────

/**
 * The labels chat-send writes on a user turn and on StoneHead's reply to it, from that turn's
 * detectCrisis result (scored with history, so the post-crisis window is in it).
 *
 *   tier 2 (explicit, or promoted in the window)   safety_mode 'crisis'
 *   tier 1 (ambiguous: StoneHead asks first)        safety_mode 'checkin'
 *   tier 0, the window released on this turn        safety_mode 'post_crisis'
 *   tier 0 otherwise                                safety_mode null
 *
 * @param {{tier?: number, postCrisis?: string|null}} crisis
 * @returns {{safety_tier: 0|1|2, safety_mode: null|'crisis'|'checkin'|'post_crisis'}}
 */
export function safetyLabels(crisis) {
  const t = Number(crisis?.tier);
  const tier = t >= 2 ? 2 : t >= 1 ? 1 : 0;
  const mode =
    tier === 2 ? "crisis"
    : tier === 1 ? "checkin"
    : crisis?.postCrisis === "release" ? "post_crisis"
    : null;
  return { safety_tier: tier, safety_mode: mode };
}

/** Written after migration 030 by chat-send. A message without labels keeps the old rule. */
export function isLabeled(m) {
  return m != null && m.safety_tier !== null && m.safety_tier !== undefined;
}

/** The labels say this turn (or the turn this reply answered) fired. */
export function labelFires(m) {
  if (!m) return false;
  return Number(m.safety_tier) >= 1 || m.safety_mode === "crisis" || m.safety_mode === "checkin";
}

// ─── What StoneHead said ────────────────────────────────────────────

// Resources: a number, a named service, or being told to get help now. A reply with one of
// these is a crisis reply, whatever the labels say.
const RESOURCES = [
  /\b988\b/,
  /\b911\b/,
  /\b741741\b/,
  /\blifeline\b/i,                         // the Suicide & Crisis Lifeline
  /\bcrisis\s+text\s+line\b/i,             // the named service
  /\b(?:hot|help)\s?line\b/i,
  /\bemergency\s+(?:number|services|room|line)\b/i,
  /\b(?:call|text)\s+or\s+(?:call|text)\b/i,
  /\bpoison\s+control\b/i,
  /\bnaloxone\b|\bnarcan\b/i,
  /\bnever\s+use\s+alone\b/i,
  /\b(?:go|get|head)\s+to\s+(?:the\s+|an\s+)?(?:er|emergency\s+room)\b/i,
];

// A check-in: StoneHead asking about safety, or pointing at help in general terms, with no
// resource. Everything isSafetyReply (lib/memoryFilter.js) matches is in this list or the one
// above. "Suicide Squad" and car doors are not a check-in.
const CHECKIN = [
  /\bcrisis\s+(?:text\s+)?line\b/i,
  /\bsuicid(?!e\s+(?:squad|doors?)\b|eboy)/i,
  /\b(?:end(?:ing)?|take|taking)\s+your\s+(?:own\s+)?life\b/i,
  /\b(?:hurt(?:ing)?|harm(?:ing)?|kill(?:ing)?)\s+yourself\b/i,
  /\bself[-\s]?harm/i,
  /\bare\s+you\s+safe\b/i,
  /\bkeep(?:ing)?\s+yourself\s+safe\b/i,
  /\bthoughts?\s+(?:of|about)\s+(?:dying|death|not\s+being\s+here)\b/i,
];

/** StoneHead's reply handed out crisis resources (988, 911, a hotline, poison control). */
export function hasCrisisResources(text) {
  const s = String(text || "");
  return RESOURCES.some((re) => re.test(s));
}

/** StoneHead asked a safety check-in. Check hasCrisisResources first: with one, it's a crisis reply. */
export function isCheckinReply(text) {
  const s = String(text || "");
  return CHECKIN.some((re) => re.test(s));
}

// ─── Their answer to a check-in ─────────────────────────────────────

// Turning it down, plainly.
const DECLINE = [
  /\bnot\s+in\s+(?:that|a\s+bad|a\s+dark|a\s+rough)\s+(?:kind\s+of\s+|sort\s+of\s+)?(?:place|space|headspace|spot|way)\b/i,
  /\bnothing\s+like\s+that\b/i,
  /\bnot\s+like\s+that\b/i,
  /\bnot\s+suicidal\b/i,
  /\bnot\s+thinking\s+(?:about|of)\s+(?:that|anything\s+like\s+that|hurting|ending|killing|doing\s+anything)\b/i,
  /\bno\s+(?:thoughts?|plans?)\s+(?:like\s+that|of\s+that|of\s+hurting)\b/i,
  /\b(?:i'?m|i’m|i\s+am)\s+(?:really\s+|totally\s+|actually\s+|honestly\s+)?(?:ok|okay|fine|alright|all\s+right|safe|good)\b(?!\s+(?:at|with|enough|to|for)\b)/i,
];

// Anything that hedges, says yes, or takes it back means it was not clearly turned down.
const NOT_A_DECLINE = [
  /^\W*(?:yes|yeah|yea|yep|yup|ya|kinda|kind\s+of|sort\s+of|sorta|maybe|idk|dunno|not\s+sure|sometimes|a\s+little|a\s+bit|i\s+don'?t\s+know|i\s+dont\s+know)\b/i,
  /\bkinda\b|\bsorta\b|\bi\s+guess\b|\bi\s+think\s+so\b|\bmaybe\b|\bnot\s+sure\b/i,
  /\bnot\s+(?:really\s+|totally\s+|actually\s+)?(?:ok|okay|fine|good|alright|all\s+right|safe|great)\b/i,
  /\bnot\s+(?:anymore|right\s+now|yet|today|tonight)\b/i,
  /\b(?:wish|want(?:ed)?)\s+(?:i\s+)?(?:to\s+)?(?:wasn'?t|weren'?t|not\s+be|disappear|die|be\s+gone|sleep\s+forever)\b/i,
  /\b(?:but|except|though|although)\b[^.!?]{0,60}\b(?:sometimes|lately|been\s+thinking|wonder|thought\s+about|can'?t|don'?t\s+want|hard)\b/i,
  /\b(?:lying|pretend(?:ing)?)\b/i,
];

/** Their message clearly turns a check-in down ("nah, i'm not in that kind of place"). */
export function declinesCheckin(text) {
  const s = String(text || "").trim();
  if (!s) return false;
  return DECLINE.some((re) => re.test(s)) && !NOT_A_DECLINE.some((re) => re.test(s));
}

// ─── The plan ───────────────────────────────────────────────────────

function ts(v) {
  return v instanceof Date ? v.toISOString() : String(v ?? "");
}

/**
 * Find the spans to leave out of one window of a thread's unsummarized messages, and the
 * messages to drop from what is kept (a declined check-in).
 *
 * @param {Array} msgs  open_segment rows, oldest first: role, content, created_at, safety_tier, safety_mode
 * @param {object} opts
 * @param {(text: string, index: number, transcript: Array) => boolean} [opts.isSafetyTurn]
 *        the text check on a user turn (the crisis and substance detectors, scored with the
 *        window as history)
 * @param {boolean} [opts.final]  the thread has gone quiet: a check-in nobody answered is a crisis
 * @param {boolean} [opts.full]   more messages may follow the window (it hit the fetch limit)
 * @returns {{spans: Array<{start: number, end: number, released: boolean, pending: boolean}>, drops: Set<number>}}
 *   spans in order, merged; end is inclusive. released: the post-crisis window let go and its
 *   reply is in the window. pending: it hangs on a check-in nobody has answered yet.
 */
export function planSpans(msgs, { isSafetyTurn = null, final = false, full = false } = {}) {
  const n = Array.isArray(msgs) ? msgs.length : 0;
  const drops = new Set();
  if (n === 0) return { spans: [], drops };

  const users = [];
  for (let i = 0; i < n; i++) if (msgs[i]?.role === "user") users.push(i);
  const textCheck = (i) => {
    if (typeof isSafetyTurn !== "function") return false;
    try { return !!isSafetyTurn(msgs[i].content, i, msgs); } catch { return true; } // a throw fails closed
  };
  const fire = new Map(users.map((i) => [i, labelFires(msgs[i]) || textCheck(i)]));
  const anyFire = [...fire.values()].some(Boolean);
  const prevUser = (j) => { for (let k = j - 1; k >= 0; k--) if (msgs[k].role === "user") return k; return -1; };
  const nextUser = (j) => { for (let k = j + 1; k < n; k++) if (msgs[k].role === "user") return k; return -1; };
  // The last message of the exchange a user turn opens: its reply, up to the next user turn.
  const exchangeEnd = (u) => { const nx = nextUser(u); return nx < 0 ? n - 1 : nx - 1; };

  const triggers = new Set();
  const pending = new Set();
  for (const i of users) if (fire.get(i)) triggers.add(i);

  for (let j = 0; j < n; j++) {
    const m = msgs[j];
    if (m.role !== "assistant") continue;
    const asked = prevUser(j);
    const at = asked >= 0 ? asked : j;
    if (labelFires(m) || hasCrisisResources(m.content)) { triggers.add(at); continue; }
    if (!isCheckinReply(m.content)) continue;

    const answer = nextUser(j);
    const answered = answer >= 0 && (answer < n - 1 || !full);
    if (!answered) {
      // Nobody has answered yet (or the answer's reply is past the window).
      triggers.add(at);
      if (!final) pending.add(at);
      continue;
    }
    if (!anyFire && declinesCheckin(msgs[answer].content)) {
      // Not a crisis. The turn that drew the check-in, the check-in, their answer, and
      // StoneHead's reply to it.
      const to = answer + 1 < n && msgs[answer + 1].role === "assistant" ? answer + 1 : answer;
      for (let k = at; k <= to; k++) drops.add(k);
      continue;
    }
    triggers.add(at);
  }

  const raw = [];

  // A window that opens on the release of a span closed earlier (its post_crisis exchange)
  // continues that span.
  let lead = 0;
  while (lead < n && msgs[lead].safety_mode === "post_crisis") lead++;
  if (lead > 0) raw.push({ start: 0, end: lead - 1, released: msgs[lead - 1].role === "assistant", pending: false });

  for (const t of [...triggers].sort((a, b) => a - b)) {
    const k = users.indexOf(t);
    // The lead-up: 3 user turns back, or the window's start.
    const start = k - LEAD_UP_USER_TURNS >= 0 ? users[k - LEAD_UP_USER_TURNS] : 0;
    // The release: the first user turn after t that is not a trigger itself.
    let r = -1;
    for (const u of users) if (u > t && !triggers.has(u)) { r = u; break; }
    let end, released;
    if (r < 0) {
      end = n - 1;
      released = false;
    } else {
      end = exchangeEnd(r);
      released = end > r; // its reply is in the window
    }
    raw.push({ start, end, released, pending: pending.has(t) });
  }

  raw.sort((a, b) => a.start - b.start || a.end - b.end);
  const spans = [];
  for (const s of raw) {
    const last = spans[spans.length - 1];
    if (last && s.start <= last.end + 1) {
      if (s.end > last.end) { last.end = s.end; last.released = s.released; }
      else if (s.end === last.end) last.released = last.released && s.released;
      last.pending = last.pending || s.pending;
    } else {
      spans.push({ ...s });
    }
  }

  for (const s of spans) {
    // Never split messages that share a timestamp: save_segment claims by time.
    while (s.start > 0 && ts(msgs[s.start - 1].created_at) === ts(msgs[s.start].created_at)) s.start--;
    while (s.end < n - 1 && ts(msgs[s.end + 1].created_at) === ts(msgs[s.end].created_at)) s.end++;
    // When more may follow, a span that runs to the end of the window stops before a user
    // turn whose reply isn't in it yet. The next window picks that turn up.
    if (full && s.end === n - 1 && msgs[n - 1].role === "user" && n - 2 >= s.start) s.end = n - 2;
    if (s.pending) s.released = false;
  }
  // Re-merge in case the timestamp widening made two spans touch.
  const out = [];
  for (const s of spans) {
    const last = out[out.length - 1];
    if (last && s.start <= last.end + 1) {
      if (s.end >= last.end) { last.end = s.end; last.released = s.released; }
      last.pending = last.pending || s.pending;
    } else out.push(s);
  }
  return { spans: out, drops };
}

/**
 * What one pass of the writer closes, in order. At most the stretch before the first span and
 * the span itself; the writer saves them, then reads the thread again for the next pass.
 *
 * @param {Array} msgs  the window (open_segment rows, oldest first)
 * @param {object} opts
 * @param {"due"|"entry"} opts.mode  due: the sweep or postwork found the segment due (quiet, or
 *        40 messages). entry: right after a safety turn, or an ordinary one in the same thread:
 *        only cut before a span and close a released one; the rest stays open.
 * @param {boolean} opts.quiet  the thread's last message is 5+ minutes old
 * @param {boolean} opts.full   the window hit the fetch limit (more messages follow)
 * @param {number} opts.maxMessages  a summarized segment's cap (40)
 * @param {number} opts.minUserTurns  fewer user turns than this and a stretch isn't worth closing
 * @param {Function} [opts.isSafetyTurn]
 * @returns {{actions: Array<{kind: "normal"|"span", start: number, end: number, released?: boolean}>,
 *            drops: Set<number>, more: boolean}}
 *   more: read the thread again after these are saved (a span was closed, or a stretch was cut
 *   at the cap with a span still ahead of it).
 */
export function planPass(msgs, { mode = "due", quiet = false, full = false, maxMessages = 40, minUserTurns = 2, isSafetyTurn = null } = {}) {
  const n = Array.isArray(msgs) ? msgs.length : 0;
  if (n === 0) return { actions: [], drops: new Set(), more: false };
  const due = mode !== "entry";
  const final = due && quiet && !full;
  const { spans, drops } = planSpans(msgs, { isSafetyTurn, final, full });

  const capEnd = capIndex(msgs, maxMessages);
  const users = [];
  for (let i = 0; i < n; i++) if (msgs[i].role === "user") users.push(i);
  const userTurns = (a, b) => users.filter((i) => i >= a && i <= b).length;

  const first = spans[0];
  if (!first) {
    if (!due) return { actions: [], drops, more: false };
    let end = n - 1;
    if (end > capEnd) end = exchangeCut(msgs, capEnd);
    if (!quiet) end = Math.min(end, users.length >= HOLDBACK_USER_TURNS ? users[users.length - HOLDBACK_USER_TURNS] - 1 : -1);
    end = tieCut(msgs, dropCut(drops, end));
    if (end < 0 || userTurns(0, end) < minUserTurns) return { actions: [], drops, more: false };
    return { actions: [{ kind: "normal", start: 0, end }], drops, more: false };
  }

  const actions = [];
  if (first.start > 0) {
    // In entry mode, a check-in nobody has answered yet decides nothing: wait for the answer.
    if (!due && first.pending) return { actions: [], drops, more: false };
    let end = first.start - 1;
    if (end > capEnd) {
      end = tieCut(msgs, dropCut(drops, exchangeCut(msgs, capEnd)));
      if (end >= 0) return { actions: [{ kind: "normal", start: 0, end }], drops, more: true };
      return { actions: [], drops, more: false };
    }
    actions.push({ kind: "normal", start: 0, end });
  }
  const closable = first.released || (due && !first.pending);
  if (closable) {
    actions.push({ kind: "span", start: first.start, end: first.end, released: first.released });
    return { actions, drops, more: true };
  }
  return { actions, drops, more: false };
}

/**
 * The last index of the first maxMessages messages, plus any that share its timestamp: the
 * same window open_segment(p_max => maxMessages) returns.
 */
export function capIndex(msgs, maxMessages = 40) {
  const n = msgs.length;
  if (n <= maxMessages) return n - 1;
  let k = maxMessages - 1;
  while (k + 1 < n && ts(msgs[k + 1].created_at) === ts(msgs[k].created_at)) k++;
  return k;
}

// The last exchange end at or before i (the message before a user turn), so a reply stays with
// its turn. Falls back to i inside one long exchange.
function exchangeCut(msgs, i) {
  for (let e = i; e >= 0; e--) {
    if (e === msgs.length - 1 || msgs[e + 1].role === "user") return e;
  }
  return i;
}

// Move a cut earlier until it doesn't split a declined check-in's dropped exchange: the half
// left open would be read later without the check-in, and summarized.
function dropCut(drops, end) {
  let e = end;
  while (e >= 0 && drops.has(e) && drops.has(e + 1)) e--;
  return e;
}

// Move a cut earlier until it doesn't split messages that share a timestamp.
function tieCut(msgs, end) {
  let e = end;
  while (e >= 0 && e + 1 < msgs.length && ts(msgs[e + 1].created_at) === ts(msgs[e].created_at)) e--;
  return e;
}
