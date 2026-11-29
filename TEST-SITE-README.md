# StoneHead test site — v2.0

Test environment for StoneHead 2.0 (photo reads + new UI). Deploys to its own
Netlify site; changes are validated here before going to the main repo.
Earlier releases will be renumbered later for the official version history.

This is the whole site repo with three changes applied: the photo reads
feature, the speed pass, and the UI polish. The Discord bot is not in here.

## Set up
1. New PRIVATE GitHub repo, push this folder as-is.
2. New Netlify site from that repo. Build settings come from netlify.toml.
3. Copy the environment variables from the main Netlify site (see below).
4. Run supabase/migrations/015_photo_reads.sql in the Supabase SQL editor
   before testing photos. Chat works without it; photos don't.

## Database updates
- `supabase/combined/002-015_all_remaining.sql`: everything after 001, one paste.
- `supabase/migrations/021_lock_client_writes.sql`: removes the unused "own row" write
  policies and write privileges from the public roles. Safe any time; the app
  only writes through the service key.
- `supabase/migrations/023_promo_codes.sql`: promo codes (promo_codes, promo_redemptions,
  promo_attempts, redeem_promo) and the first code, STONEHEAD14. Run it before deploying
  that code.
- `supabase/migrations/022_avatars.sql`: profile avatars (users.avatar_id). Run it
  before deploying that code (without it the profile loads with the letter).
- `supabase/migrations/020_support_requests.sql`: the support form. Run it before
  deploying that code (without it reports are emailed but not saved).
- `supabase/combined/015-019_live_release.sql`: for the LIVE site (which has run
  001-014). 015 through 019 in one paste, safe to re-run. Run it before the
  live deploy.
- `supabase/combined/016-019_all_2.0_and_2.1.sql`: 016 through 019 in one paste
  (safe to re-run, safe if some were already run). Easiest option.
- `supabase/combined/016-017_deletion_and_feedback.sql`: delete-my-account
  (016) and reply thumbs (017). Run it BEFORE deploying that code: deleting
  an account and rating replies need it. Chat and profile still load without it.
- `supabase/migrations/018_app_version.sql`: stamps the app version on
  messages, ratings and data-toggle consent. Run it before deploying that code.
- `supabase/migrations/019_passes_and_rollover.sql`: passes, per-day photo
  usage, rollover. Run it BEFORE deploying that code: photo reads call its
  functions (claim_photo) and fail without it.

## Passes (Stripe, test mode on this site)
Netlify env: STRIPE_SECRET_KEY (sk_test_...), STRIPE_WEBHOOK_SECRET (whsec_...),
STRIPE_PRICE_7DAY, STRIPE_PRICE_30DAY, and SITE_URL set to this site. Stripe
webhook endpoint: https://<this site>/api/stripe/webhook, events
checkout.session.completed and charge.refunded (a full refund takes the pass back). Test card: 4242 4242 4242 4242.

## Environment variables
Required: SUPABASE_URL, SUPABASE_ANON_KEY, SUPABASE_SERVICE_ROLE_KEY,
OPENROUTER_API_KEY, AI_MODEL, INTERNAL_TASK_SECRET.
Test site only: DISABLE_SIGNUP=true and REACT_APP_DISABLE_SIGNUP=true to make
it invite-only (no sign-up button, register endpoint returns 403). Create your
login in Supabase → Authentication → Users instead.
Everything else has a default. Netlify sets URL on its own, so the
background memory/title job calls the test site, not the main one.

## Test models (v2.2.4)
The profile menu has a TEST MODELS section with two boxes: the chat model and
the photo read model. Type an OpenRouter id (like openai/gpt-6-luna) and your
next message uses it. No env change, no redeploy. A blank box uses the Netlify
setting, which shows as the box's placeholder (AI_MODEL_CHAT, AI_MODEL_VISION).
- Saved on the device you typed it on, not on your account.
- A typed model answers alone, with no fallback model behind it, so the reply
  you read is that model's. If it fails, the error bubble says why (a typo in
  the id, a model that needs reasoning turned on, a text-only model asked to
  read a photo).
- A green line above the chat box shows which typed models are on.
- Titles and memory summaries still use their Netlify models.
- Only works while DISABLE_SIGNUP=true. With signups open (the live site), the
  section doesn't show and the server ignores the field, so this code is safe
  to carry over.

## Heads up
- Same Supabase keys = same database as the live site. Real accounts, real
  messages. Test with your own account.
- Same OpenRouter key = same balance. Photo reads cost about 1-2 cents each.
- Password reset emails link to stoneheadai.com unless you set SITE_URL to
  the test site's address.

## Also fixed
package-lock.json was out of sync with package.json (npm ci refused it).
Regenerated; npm ci, npm run check, and the build all pass clean.
