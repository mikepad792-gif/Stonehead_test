// POST /api/profile/settings
// Body: { warn_rollover?: boolean, skip_training_prompt?: boolean, avatar_id?: string | null,
//         notify_updates?: boolean, notice_seen?: string }
// Response: { warn_rollover?, skip_training_prompt?, avatar_id?, notify_updates_at?, notice_seen? }
//           (what was saved)
//
// The two profile toggles. Each is how a "don't show again" gets undone:
//   warn_rollover         warn before a photo comes out of rollover
//   skip_training_prompt  skip the thumbs-up "share it" dialog
// And the avatar (migration 022): an id from src/avatars.js, or null for the
// letter. A 21+ avatar needs the Talk the Plant gate (lib/avatars.js).
// And update emails (migration 032):
//   notify_updates  the "email me about big updates" switch: true stamps
//                   users.notify_updates_at with now, false clears it
//   notice_seen     an answer to the one-time notice (src/notice.js); only the
//                   current NOTICE_ID is taken. "yes, email me" sends it with
//                   notify_updates: true. "no thanks" sends it alone, so it
//                   never opts anyone in (or out).
// Only these fields; anything else is ignored.

import { authenticateRequest, errorResponse, jsonResponse } from "../lib/auth.js";
import { supabaseAdmin } from "../lib/supabase.js";
import { findAvatar, passesAdultGate } from "../lib/avatars.js";
import { isMissingNoticeColumn } from "../lib/updateEmails.js";
import { NOTICE_ID } from "../src/notice.js";

const FIELDS = ["warn_rollover", "skip_training_prompt"];

export async function handler(event) {
  if (event.httpMethod !== "POST") {
    return errorResponse(405, "Method not allowed");
  }

  const auth = await authenticateRequest(event);
  if (auth.error) {
    return errorResponse(auth.status, auth.error);
  }

  let body;
  try {
    body = JSON.parse(event.body || "{}");
  } catch {
    return errorResponse(400, "Invalid JSON body");
  }

  const patch = {};
  for (const f of FIELDS) {
    if (body?.[f] === undefined) continue;
    if (typeof body[f] !== "boolean") return errorResponse(400, `${f} must be true or false`);
    patch[f] = body[f];
  }
  if (body?.avatar_id !== undefined) {
    if (body.avatar_id === null) {
      patch.avatar_id = null;
    } else {
      const avatar = findAvatar(body.avatar_id);
      if (!avatar) return errorResponse(400, "that avatar doesn't exist");
      if (avatar.adult) {
        const { data: user } = await supabaseAdmin
          .from("users")
          .select("age_verified, self_reported_age_band")
          .eq("id", auth.user_id)
          .maybeSingle();
        if (!passesAdultGate(user)) return errorResponse(403, "that avatar is 21+");
      }
      patch.avatar_id = avatar.id;
    }
  }
  if (body?.notify_updates !== undefined) {
    if (typeof body.notify_updates !== "boolean") return errorResponse(400, "notify_updates must be true or false");
    patch.notify_updates_at = body.notify_updates ? new Date().toISOString() : null;
  }
  if (body?.notice_seen !== undefined) {
    if (body.notice_seen !== NOTICE_ID) return errorResponse(400, "that notice isn't the current one");
    patch.notice_seen = NOTICE_ID;
  }
  if (!Object.keys(patch).length) {
    return errorResponse(400, "nothing to update");
  }

  const { error } = await supabaseAdmin.from("users").update(patch).eq("id", auth.user_id);
  if (error) {
    // Without migration 032 there are no notice columns. The app hides the
    // notice and the switch then (profile-get), so only a stale or hand-made
    // request gets here.
    if (("notice_seen" in patch || "notify_updates_at" in patch) && isMissingNoticeColumn(error)) {
      console.error("profile/settings: no notice columns (migration 032 not applied?):", error.message);
      return errorResponse(503, "that isn't switched on yet");
    }
    console.error("profile/settings update failed:", error.message);
    return errorResponse(500, "couldn't save that. try again in a sec");
  }
  return jsonResponse(200, patch);
}
