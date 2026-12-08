// api/updates-send.js
// POST /.netlify/functions/updates-send   (manual only; header x-internal-secret)
//
// Emails everyone who asked for update emails (users.notify_updates_at set,
// migration 032). Nothing calls this and it has no schedule: it only runs when
// someone with INTERNAL_TASK_SECRET calls it, by hand
// (scripts/send-update-email.mjs, or curl).
//
// Body:
//   campaign      a short name for this email, like "2026-12-brain-work-done".
//                 It's part of the idempotency key Resend checks (lib/email.js),
//                 so calling a page again can't email anyone twice. Resend
//                 forgets keys after a while: a new email needs a new name,
//                 and an old one shouldn't be re-run days later.
//   subject, text the email, in plain text. The unsubscribe footer is added.
//   send          true to send. Anything else is a dry run: how many people it
//                 would go to and the email as they'd get it. Nothing is sent.
//   after         start after this account id (the last call's next_after)
//   only_user_id  send to just this account, if it's opted in (try yourself first)
//
// Response, sending: { sent, already_sent, skipped, failed: [{ user_id, error }],
//                      next_after, remaining, done }
// One page per call: one email at a time, spaced under Resend's rate limit
// (one retry after a 429), stopping well inside the function's time limit.
// Call again with after = next_after until done is true, like
// api/backfill-titles.js.
//
// The unsubscribe links point at the address this is called on, so call it on
// the site people use (https://stoneheadai.com on live).

import { errorResponse, jsonResponse, safeEqual } from "../lib/auth.js";
import { supabaseAdmin } from "../lib/supabase.js";
import { sendEmail } from "../lib/email.js";
import { emailFooter, isMissingNoticeColumn, unsubscribeUrl } from "../lib/updateEmails.js";

const PAGE = 20;            // accounts read per call; the time budget usually ends it first
const GAP_MS = 600;         // between sends: under 2 a second
const RETRY_429_MS = 2000;  // wait once after a 429, then give up on that one
const BUDGET_MS = 7000;     // stop starting new sends after this
const CAMPAIGN_RE = /^[a-z0-9][a-z0-9-]{2,63}$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

const fromAddress = () => process.env.UPDATES_EMAIL_FROM || "StoneHead <noreply@stoneheadai.com>";
const replyTo = () => process.env.SUPPORT_EMAIL_TO || "support@stoneheadai.com";

let clock = { now: () => Date.now(), sleep: (ms) => new Promise((r) => setTimeout(r, ms)) };
/** Test hook: replace the clock and the waits. Pass null to restore. */
export function setTimingForTests(t) {
  clock = t || { now: () => Date.now(), sleep: (ms) => new Promise((r) => setTimeout(r, ms)) };
}

function siteOrigin(event) {
  try { if (event.rawUrl) return new URL(event.rawUrl).origin; } catch {}
  return process.env.URL || null;
}

/** The opted-in accounts, optionally after a cursor or just one. */
function optedIn(query, { after, only }) {
  let q = query.not("notify_updates_at", "is", null);
  if (only) q = q.eq("id", only);
  if (after) q = q.gt("id", after);
  return q;
}

export async function handler(event) {
  if (event.httpMethod !== "POST") return errorResponse(405, "Method not allowed");
  const expected = process.env.INTERNAL_TASK_SECRET;
  if (!expected) {
    console.error("INTERNAL_TASK_SECRET env var is not set");
    return errorResponse(500, "Server misconfigured");
  }
  const provided = event.headers?.["x-internal-secret"] || event.headers?.["X-Internal-Secret"];
  if (!safeEqual(provided, expected)) return errorResponse(401, "Unauthorized");

  let body;
  try {
    body = JSON.parse(event.body || "{}");
  } catch {
    return errorResponse(400, "Invalid JSON body");
  }
  const campaign = typeof body.campaign === "string" ? body.campaign : "";
  const subject = typeof body.subject === "string" ? body.subject.trim() : "";
  const text = typeof body.text === "string" ? body.text.trim() : "";
  const after = body.after ?? null;
  const only = body.only_user_id ?? null;
  if (!CAMPAIGN_RE.test(campaign)) return errorResponse(400, "campaign: 3 to 64 lowercase letters, digits and dashes");
  if (!subject || subject.length > 150 || /[\r\n]/.test(subject)) return errorResponse(400, "subject: one line, up to 150 characters");
  if (!text || text.length > 20000) return errorResponse(400, "text: up to 20000 characters");
  if (after !== null && !UUID_RE.test(after)) return errorResponse(400, "after must be an account id");
  if (only !== null && !UUID_RE.test(only)) return errorResponse(400, "only_user_id must be an account id");
  const origin = siteOrigin(event);
  if (!origin) return errorResponse(500, "no site address for the unsubscribe links");

  const countLeft = async (cursor) => {
    const { count, error } = await optedIn(supabaseAdmin.from("users").select("id", { count: "exact", head: true }), { after: cursor, only });
    return { count: count || 0, error };
  };

  // Dry run: who it would go to and what they'd get.
  if (body.send !== true) {
    const { count, error } = await countLeft(after);
    if (error) return missingOrFailed(error);
    return jsonResponse(200, {
      dry_run: true,
      campaign,
      recipients: count,
      from: fromAddress(),
      reply_to: replyTo(),
      subject,
      text: text + emailFooter("<unsubscribe link>"),
    });
  }

  const { data: users, error } = await optedIn(supabaseAdmin.from("users").select("id, email"), { after, only })
    .order("id", { ascending: true })
    .limit(PAGE);
  if (error) return missingOrFailed(error);

  const started = clock.now();
  let lastSend = -Infinity, next_after = after, sent = 0, already_sent = 0, skipped = 0;
  const failed = [];
  for (const user of users || []) {
    if (clock.now() - started > BUDGET_MS) break;
    next_after = user.id;
    if (!user.email) { skipped++; continue; }
    const link = unsubscribeUrl(origin, user.id);
    const email = {
      from: fromAddress(),
      to: user.email,
      replyTo: replyTo(),
      subject,
      text: text + emailFooter(link),
      headers: { "List-Unsubscribe": `<${link}>`, "List-Unsubscribe-Post": "List-Unsubscribe=One-Click" },
      idempotencyKey: `update-email/${campaign}/${user.id}`,
    };
    let result;
    for (let attempt = 0; attempt < 2; attempt++) {
      const wait = lastSend + GAP_MS - clock.now();
      if (wait > 0) await clock.sleep(wait);
      lastSend = clock.now();
      result = await sendEmail(email);
      if (result.status !== 429 || attempt === 1) break;
      await clock.sleep(RETRY_429_MS);
    }
    if (result.ok) sent++;
    // 409: Resend already has this key (sent before, or still sending).
    else if (result.status === 409) already_sent++;
    else failed.push({ user_id: user.id, error: result.error || "send failed" });
  }

  const { count: remaining, error: countError } = await countLeft(next_after);
  if (countError) console.error("updates/send: remaining count failed:", countError.message);
  const summary = { sent, already_sent, skipped, failed, next_after, remaining: countError ? null : remaining, done: !countError && remaining === 0 };
  console.log("updates/send:", JSON.stringify({ campaign, sent, already_sent, skipped, failed: failed.length, remaining }));
  return jsonResponse(200, summary);
}

function missingOrFailed(error) {
  if (isMissingNoticeColumn(error)) return errorResponse(503, "migration 032 isn't applied on this database");
  console.error("updates/send: read failed:", error.message);
  return errorResponse(500, "couldn't read the list");
}
