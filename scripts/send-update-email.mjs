#!/usr/bin/env node
// scripts/send-update-email.mjs
// Runs the update-email sender (api/updates-send.js) by hand. A dry run unless
// you pass --send.
//
//   INTERNAL_TASK_SECRET=... node scripts/send-update-email.mjs \
//     --site https://stoneheadai.com --campaign 2026-12-brain-work-done \
//     --subject "the brain work is done" --text-file email.txt [--only <account id>] [--send]
//
// Dry run: prints how many people it would go to and the email as they'd get it.
// --only <id>: just that account (yours), to see the real email first.
// --send: sends, a page per call, until everyone's had it, printing each page.
// If it stops partway, run it again with --after <the last next_after printed>.
// A page sent twice doesn't email anyone twice (see the campaign note in the
// sender).

import { readFileSync } from "node:fs";

const args = process.argv.slice(2);
const opt = (name) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 && i + 1 < args.length ? args[i + 1] : null;
};
const site = (opt("site") || "").replace(/\/+$/, "");
const textFile = opt("text-file");
const secret = process.env.INTERNAL_TASK_SECRET;
if (!site || !opt("campaign") || !opt("subject") || !textFile || !secret) {
  console.error("needs --site, --campaign, --subject, --text-file, and INTERNAL_TASK_SECRET in the environment");
  process.exit(2);
}

const base = {
  campaign: opt("campaign"),
  subject: opt("subject"),
  text: readFileSync(textFile, "utf8"),
  ...(opt("only") ? { only_user_id: opt("only") } : {}),
};

async function call(body) {
  const res = await fetch(`${site}/.netlify/functions/updates-send`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-internal-secret": secret },
    body: JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({ error: `HTTP ${res.status}, not JSON` }));
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
}

if (!args.includes("--send")) {
  const d = await call({ ...base, ...(opt("after") ? { after: opt("after") } : {}) });
  console.log(`dry run: ${d.recipients} recipient(s)\nfrom: ${d.from}\nreply-to: ${d.reply_to}\nsubject: ${d.subject}\n\n${d.text}`);
  console.log("nothing was sent. add --send to send it.");
  process.exit(0);
}

let after = opt("after");
const totals = { sent: 0, already_sent: 0, skipped: 0, failed: 0 };
for (;;) {
  const d = await call({ ...base, send: true, ...(after ? { after } : {}) });
  for (const k of ["sent", "already_sent", "skipped"]) totals[k] += d[k];
  totals.failed += d.failed.length;
  for (const f of d.failed) console.log(`  failed ${f.user_id}: ${f.error}`);
  console.log(`page: sent ${d.sent}, already sent ${d.already_sent}, skipped ${d.skipped}, failed ${d.failed.length}; next_after ${d.next_after}; remaining ${d.remaining}`);
  if (d.done) break;
  if (d.remaining === null) { console.error("couldn't count what's left. run again with --after", d.next_after); process.exit(1); }
  if (d.next_after === after) { console.error("no progress on that page. stopping; run again with --after", after); process.exit(1); }
  after = d.next_after;
}
console.log(`done: ${JSON.stringify(totals)}`);
