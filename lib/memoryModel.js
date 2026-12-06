// lib/memoryModel.js
// One JSON-returning model call for the memory writers (segment summaries,
// the dream pass). Same rules as the hotfix's summarizeSession: no reasoning,
// a generous token budget, and a warn line for EVERY way it can come back
// empty, so nothing is ever dropped silently. The warn lines carry only the
// path, the finish_reason and the content length: never model text or chat
// content (privacy policy).

import { openrouterChat } from "./openrouter.js";

/**
 * @param {object} args
 * @param {string} args.model
 * @param {string} args.system
 * @param {string} args.user
 * @param {string} args.label        - names the caller in warn lines ("segment summary")
 * @param {number} [args.maxTokens]  - at least 1000 for these calls
 * @param {number} [args.temperature]
 * @returns {Promise<object|null>} the parsed JSON object, or null (already logged)
 */
export async function callJsonModel({ model, system, user, label, maxTokens = 1500, temperature = 0.3 }) {
  const data = await openrouterChat(model,
    [
      { role: "system", content: system },
      { role: "user", content: user },
    ],
    {
      max_tokens: Math.max(1000, maxTokens),
      temperature,
      // The budget is for the JSON, not reasoning scaffold before it.
      reasoning: { enabled: false },
    }
  );

  if (!data) {
    warnNull(label, "no data from openrouterChat", data, "");
    return null;
  }
  const content = data.choices?.[0]?.message?.content;
  let raw = typeof content === "string" ? content.trim() : "";
  if (!raw) {
    warnNull(label, "empty content", data, "");
    return null;
  }
  const rawContent = raw;
  raw = raw.replace(/```json|```/g, "").trim();
  const jsonMatch = raw.match(/\{[\s\S]*\}/);
  if (!jsonMatch) {
    warnNull(label, "no JSON object found", data, rawContent);
    return null;
  }
  try {
    const parsed = JSON.parse(jsonMatch[0]);
    if (!parsed || typeof parsed !== "object") {
      warnNull(label, "JSON is not an object", data, rawContent);
      return null;
    }
    return parsed;
  } catch {
    warnNull(label, "JSON.parse failed", data, rawContent);
    return null;
  }
}

export function warnNull(label, path, data, content) {
  console.warn(
    `${label} returned null: ${path}`,
    JSON.stringify({
      finish_reason: data?.choices?.[0]?.finish_reason || "missing",
      content_len: typeof content === "string" ? content.length : 0,
    })
  );
}
