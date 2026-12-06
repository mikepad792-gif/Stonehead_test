// api/memory-dream-background.js
// POST /.netlify/functions/memory-dream-background  (internal only, x-internal-secret)
//
// Body, one of:
//   { user_ids: [uuid, ...], as_of?: ISO date }   the dream pass for each user
//                                                 (from api/memory-dream.js, or by hand)
//   { backfill: true, days?: 30, limit?: 100 }     one-off on launch: facts from existing
//                                                 summaries for users active in the last
//                                                 `days` days who have no facts yet
//
// Background function: the caller gets a 202, the work gets 15 minutes.

import { errorResponse, jsonResponse } from "../lib/auth.js";
import { internalSecretError } from "../lib/internalInvoke.js";
import { runDream, backfillFacts } from "../lib/dreamMemory.js";

const MAX_USERS = 25;

export async function handler(event) {
  if (event.httpMethod !== "POST") return errorResponse(405, "Method not allowed");
  const denied = internalSecretError(event);
  if (denied) return errorResponse(denied.status, denied.message);

  let body;
  try {
    body = JSON.parse(event.body || "{}");
  } catch {
    return errorResponse(400, "Invalid JSON body");
  }

  if (body.backfill === true) {
    const days = Number.isInteger(body.days) && body.days > 0 ? Math.min(body.days, 90) : 30;
    const limit = Number.isInteger(body.limit) && body.limit > 0 ? Math.min(body.limit, 200) : 100;
    const results = await backfillFacts({ days, limit });
    console.log("memory backfill:", JSON.stringify({
      users: results.length,
      statuses: results.reduce((acc, r) => ({ ...acc, [r.status]: (acc[r.status] || 0) + 1 }), {}),
    }));
    return jsonResponse(200, { ok: true });
  }

  const ids = Array.isArray(body.user_ids) ? body.user_ids.filter((x) => typeof x === "string").slice(0, MAX_USERS) : [];
  if (ids.length === 0) return errorResponse(400, "user_ids or backfill is required");
  const asOf = typeof body.as_of === "string" ? body.as_of : null;

  const statuses = [];
  for (const userId of ids) {
    const r = await runDream({ userId, asOf, mode: asOf ? "manual" : "nightly" });
    statuses.push(r.status);
  }
  console.log("memory dreams:", JSON.stringify(statuses));
  return jsonResponse(200, { ok: true });
}
