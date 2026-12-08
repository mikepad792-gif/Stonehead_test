// lib/updateEmails.js
// Update emails (migration 032): the signed unsubscribe link, the footer every
// email ends with, and how to tell that 032 isn't applied yet. Used by
// api/updates-send.js (the manual sender), api/updates-unsubscribe.js (what
// the link opens) and api/profile-settings.js.
//
// The link carries the account id and an HMAC of it, so it works without
// logging in and can't be pointed at someone else's account. The key is
// derived from INTERNAL_TASK_SECRET, so there's nothing new to set up.
// Changing that secret retires every link already sent; the page then tells
// people to use the profile switch instead.

import crypto from "crypto";
import { safeEqual } from "./auth.js";

export const UNSUBSCRIBE_PATH = "/api/updates/unsubscribe";
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

function signingKey() {
  const secret = process.env.INTERNAL_TASK_SECRET;
  if (!secret) return null;
  return crypto.createHmac("sha256", secret).update("stonehead update emails: unsubscribe link v1").digest();
}

const sign = (key, userId) => crypto.createHmac("sha256", key).update(`unsubscribe:${userId}`).digest("base64url");

/** The token in one account's unsubscribe link, or null if it can't be made. */
export function unsubscribeToken(userId) {
  const key = signingKey();
  if (!key || typeof userId !== "string" || !UUID_RE.test(userId)) return null;
  return `${userId}.${sign(key, userId)}`;
}

/** The account id a token was made for, or null if it isn't one of ours. */
export function verifyUnsubscribeToken(token) {
  const key = signingKey();
  if (!key || typeof token !== "string" || token.length > 200) return null;
  const dot = token.indexOf(".");
  const userId = token.slice(0, dot);
  if (dot < 0 || !UUID_RE.test(userId)) return null;
  return safeEqual(token.slice(dot + 1), sign(key, userId)) ? userId : null;
}

/** The full unsubscribe link for an account, on the given site (https://host). */
export function unsubscribeUrl(origin, userId) {
  const token = unsubscribeToken(userId);
  return token ? `${origin}${UNSUBSCRIBE_PATH}?t=${encodeURIComponent(token)}` : null;
}

/** What every update email ends with. */
export function emailFooter(link) {
  return `\n\nyou're getting this because you asked for StoneHead update emails.\nunsubscribe: ${link}\n`;
}

/**
 * True when a Supabase error means the 032 columns aren't there: 42703 from a
 * select, PGRST204 from an update or insert.
 */
export function isMissingNoticeColumn(error) {
  return error?.code === "42703" || error?.code === "PGRST204"
    || /notice_seen|notify_updates_at/.test(String(error?.message || ""));
}
