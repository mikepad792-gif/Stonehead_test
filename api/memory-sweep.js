// api/memory-sweep.js
// Scheduled every 15 minutes (netlify.toml). Finds every thread with a
// segment ready to summarize (30 minutes quiet, or 40 unsummarized messages,
// at least 2 user turns, active in the last 7 days) and hands them to
// memory-segment-background. It does no summarizing itself: scheduled
// functions are capped at 30 seconds and take no payload.
//
// Covers the users who don't come back; chat-postwork-background closes the
// rest within 5 minutes of a thread going quiet. Writing the same segment
// twice is safe: save_segment() lets one writer claim it.
//
// Scheduled functions run on their schedule only for published deploys. On a
// branch deploy or Deploy Preview, use "Run now" on the Functions page.

import { supabaseAdmin } from "../lib/supabase.js";
import { invokeBackground, chunk } from "../lib/internalInvoke.js";

const SWEEP_LIMIT = 200;   // threads per run; the rest wait 15 minutes
const PER_INVOKE = 5;      // threads per background invocation

export async function handler() {
  const { data, error } = await supabaseAdmin.rpc("threads_to_summarize", {
    p_quiet: "30 minutes",
    p_limit: SWEEP_LIMIT,
  });
  if (error) {
    console.error("memory sweep: threads_to_summarize failed:", error.message);
    return { statusCode: 500, body: "" };
  }
  const threadIds = (data || []).map((r) => r.thread_id);
  const statuses = await Promise.all(
    chunk(threadIds, PER_INVOKE).map((ids) => invokeBackground("memory-segment-background", { thread_ids: ids }))
  );
  console.log("memory sweep:", JSON.stringify({ threads: threadIds.length, invocations: statuses.length,
    accepted: statuses.filter((s) => s === 202).length }));
  return { statusCode: 200, body: "" };
}
