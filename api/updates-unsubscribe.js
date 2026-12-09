// api/updates-unsubscribe.js
// GET or POST /api/updates/unsubscribe?t=<token>
//
// What the unsubscribe link in an update email opens. lib/updateEmails.js
// signs the token; api/updates-send.js puts the link in every email. No login:
// the token is the permission, and all it can do is turn update emails off
// for the one account it was made for (clears users.notify_updates_at).
//
//   GET   a page with one button. Opening the link changes nothing, because
//         mail scanners open the links in an email on their own, and a link
//         that unsubscribed on open would quietly stop emails people asked for.
//   POST  unsubscribes. The page's button posts here, and so do mail apps'
//         own unsubscribe buttons (one-click, RFC 8058: the email's
//         List-Unsubscribe-Post header; the body is ignored).
//
// Without migration 032 nothing could have been sent, so a link can't exist;
// the update just fails and the page says to try again.

import { supabaseAdmin } from "../lib/supabase.js";
import { verifyUnsubscribeToken } from "../lib/updateEmails.js";
import { NOTIFY_SETTING_LABEL } from "../src/notice.js";

const HEADERS = {
  "Content-Type": "text/html; charset=utf-8",
  "Cache-Control": "no-store",
  "X-Robots-Tag": "noindex",
  "Referrer-Policy": "no-referrer",
  "X-Frame-Options": "DENY",
  "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; img-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
};

const esc = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const SWITCH = `"${NOTIFY_SETTING_LABEL}"`;

// Each page: a title, a line or two, and either the button or a way back.
export const PAGES = {
  confirm: {
    title: "stop update emails?",
    body: `this turns off StoneHead update emails for your account. you can turn them back on anytime with ${SWITCH} in your profile.`,
  },
  done: {
    title: "you're unsubscribed",
    body: `no more update emails. if you change your mind, turn on ${SWITCH} in your profile.`,
  },
  badLink: {
    title: "that link didn't work",
    body: `it might be old or cut off. you can turn update emails off yourself: open your profile and switch off ${SWITCH}.`,
  },
  failed: {
    title: "couldn't do that just now",
    body: `try the link again in a minute, or switch off ${SWITCH} in your profile.`,
  },
  method: {
    title: "that doesn't work here",
    body: "open the unsubscribe link from the email.",
  },
};

function page(status, which, token = null) {
  const p = PAGES[which];
  const action = token
    ? `<form method="post" action="/api/updates/unsubscribe?t=${encodeURIComponent(token)}"><button type="submit">unsubscribe</button></form>`
    : `<p><a href="/">open StoneHead</a></p>`;
  const html = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(p.title)} · StoneHead</title>
<style>
  body { margin: 0; min-height: 100vh; display: flex; align-items: center; justify-content: center; background: #141412; color: #d4d0c8; font-family: system-ui, sans-serif; }
  main { max-width: 420px; padding: 32px 24px; text-align: center; }
  img { width: 72px; height: 72px; }
  h1 { font-family: Menlo, monospace; font-size: 20px; font-weight: 400; margin: 12px 0 10px; }
  p { color: #8a8a7a; font-size: 15px; line-height: 1.55; margin: 0 0 20px; }
  button { background: #4A7C59; color: #d4d0c8; border: none; border-radius: 999px; padding: 10px 22px; font: 600 14px Menlo, monospace; cursor: pointer; }
  a { color: #7ddf9a; }
</style></head>
<body><main>
<img src="/images/stonehead-clean.png" alt="">
<h1>${esc(p.title)}</h1>
<p>${esc(p.body)}</p>
${action}
</main></body></html>
`;
  return { statusCode: status, headers: HEADERS, body: html };
}

export async function handler(event) {
  const method = event.httpMethod;
  if (method !== "GET" && method !== "POST") return page(405, "method");

  const token = event.queryStringParameters?.t;
  const userId = verifyUnsubscribeToken(token);
  if (!userId) return page(400, "badLink");
  if (method === "GET") return page(200, "confirm", token);

  const { error } = await supabaseAdmin.from("users").update({ notify_updates_at: null }).eq("id", userId);
  if (error) {
    console.error("updates/unsubscribe failed:", error.message);
    return page(500, "failed");
  }
  console.log("updates/unsubscribe: done");
  return page(200, "done");
}
