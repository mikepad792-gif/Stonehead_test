// lib/internalInvoke.js
// Hands work from a scheduled function to a background function. Scheduled
// functions are capped at 30 seconds and take no payload, so they only list
// what needs doing and POST it here; the -background function gets 15 minutes.
// Each call waits only for the 202 handshake.

import { safeEqual } from "./auth.js";

/** POST a JSON body to one of this site's background functions. Returns the HTTP status, or 0. */
export async function invokeBackground(name, body) {
  try {
    const res = await fetch(`${process.env.URL}/.netlify/functions/${name}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-internal-secret": process.env.INTERNAL_TASK_SECRET,
      },
      body: JSON.stringify(body),
    });
    if (res.status !== 202) {
      console.error(`${name} invoke unexpected status:`, JSON.stringify({ status: res.status }));
    }
    return res.status;
  } catch (e) {
    console.error(`${name} invoke failed:`, e.message);
    return 0;
  }
}

/** The x-internal-secret gate the background functions share. Fails closed. */
export function internalSecretError(event) {
  const expected = process.env.INTERNAL_TASK_SECRET;
  if (!expected) {
    console.error("INTERNAL_TASK_SECRET env var is not set");
    return { status: 500, message: "Server misconfigured" };
  }
  const provided = event.headers?.["x-internal-secret"] || event.headers?.["X-Internal-Secret"];
  if (!safeEqual(provided, expected)) return { status: 401, message: "Unauthorized" };
  return null;
}

/** Split a list into chunks of n. */
export function chunk(list, n) {
  const out = [];
  for (let i = 0; i < list.length; i += n) out.push(list.slice(i, i + n));
  return out;
}
