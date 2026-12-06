// api/memory-dream.js
// Scheduled nightly (netlify.toml). Lists users with a new summary since
// their last dream (users_to_dream(), migration 027) and hands them to
// memory-dream-background, which runs the dream pass (lib/dreamMemory.js)
// for each. Same pattern as the segment sweep: a scheduled function is capped
// at 30 seconds and takes no payload, so it only lists.
//
// Scheduled functions run on their schedule only for published deploys. On a
// branch deploy or Deploy Preview, use "Run now" on the Functions page.

import { supabaseAdmin } from "../lib/supabase.js";
import { invokeBackground, chunk } from "../lib/internalInvoke.js";

const DREAM_LIMIT = 500;   // users per night; the rest go first tomorrow (oldest new summary first)
const PER_INVOKE = 10;     // users per background invocation (~15 minutes of budget each)

export async function handler() {
  const { data, error } = await supabaseAdmin.rpc("users_to_dream", { p_limit: DREAM_LIMIT });
  if (error) {
    console.error("memory dream: users_to_dream failed:", error.message);
    return { statusCode: 500, body: "" };
  }
  const userIds = (data || []).map((r) => r.user_id);
  const statuses = await Promise.all(
    chunk(userIds, PER_INVOKE).map((ids) => invokeBackground("memory-dream-background", { user_ids: ids }))
  );
  console.log("memory dream:", JSON.stringify({ users: userIds.length, invocations: statuses.length,
    accepted: statuses.filter((s) => s === 202).length }));
  return { statusCode: 200, body: "" };
}
