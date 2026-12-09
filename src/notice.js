// src/notice.js
// The one-time notice the app shows on load (NoticeCard in App.jsx), and the
// update-email switch in the profile. Shared with the server: profile-get and
// profile-settings check NOTICE_ID, so the id and the copy can't drift apart.
//
// A new notice is a new NOTICE_ID. Everyone whose users.notice_seen isn't that
// id sees it once (migration 032), on whichever device they open first.
//
// No em dashes in any of this copy (scripts/update-notice-check.mjs checks).

export const NOTICE_ID = "2026-12-brain-work";

export const NOTICE_COPY = {
  text: "heads up... we're working on my brain right now. some of my answers might come out a little off, and a few things might break while we tinker. sorry about that. if something seems weird, tap 👎 so we can fix it.",
  question: "want an email when we're done?",
  yes: "yes, email me",
  no: "no thanks",
  // The toast after "yes, email me".
  thanks: "got it. I'll email you when we're done",
};

// The profile switch: sets or clears users.notify_updates_at.
export const NOTIFY_SETTING_LABEL = "email me about big updates";
