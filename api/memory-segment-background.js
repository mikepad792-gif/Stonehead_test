// api/memory-segment-background.js
// POST /.netlify/functions/memory-segment-background  (internal only)
// Body: { thread_ids: [uuid, ...], mode?: "due" | "entry" }
//   from api/memory-sweep.js (due), and from api/chat-send.js right after a
//   safety turn (entry: cut the segment before the crisis span and leave the
//   span open until it releases; lib/safetySpan.js).
// Writes each thread's open segment (lib/segmentMemory.js). Background
// function: the caller gets a 202, the work gets 15 minutes. At-least-once
// delivery is safe because save_segment() claims each segment once.

import { errorResponse, jsonResponse } from "../lib/auth.js";
import { internalSecretError } from "../lib/internalInvoke.js";
import { writeSegment } from "../lib/segmentMemory.js";

const MAX_THREADS = 20;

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
  const ids = Array.isArray(body.thread_ids) ? body.thread_ids.filter((x) => typeof x === "string").slice(0, MAX_THREADS) : [];
  if (ids.length === 0) return errorResponse(400, "thread_ids is required");

  const mode = body.mode === "entry" ? "entry" : "due";

  const statuses = [];
  for (const threadId of ids) {
    const r = await writeSegment({ threadId, mode });
    statuses.push(r.pieces.length > 1 ? r.pieces.map((p) => p.status).join("+") : r.status);
  }
  console.log("memory segments:", JSON.stringify({ mode, statuses }));
  return jsonResponse(200, { ok: true });
}
