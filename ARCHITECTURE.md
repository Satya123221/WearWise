# WearWise Architecture

**Know what you own. Know what to wear. Know what to buy.**

A modular monolith — deliberately. One React client, one typed server
action layer, one database. No microservices, no event bus, no custom
ML infrastructure (§33 of the intelligence brief).

## System map

```text
                    USER
                     │
                     ▼
        React client (client/src/App.tsx)
        Views: Dashboard · Wardrobe · Add · AI Stylist · Snap & Style
               Buy/Skip · Smart Shop · Analytics · Pack Smart
               Unique Edge · Intelligence · Style DNA/Profile
                     │
        WearWiseProvider — React Context + useReducer (one store)
        models/ · store/ · services/ · intelligence/ · ai/ · analytics/
                     │  typed actions (client/src/api.ts)
                     ▼
        Server actions (server/src/actions.ts)
        Intelligence Layer engines (durable, over real rows)
                     │
                     ▼
        Database (server/src/schema.ts, drizzle/ migrations)
        profiles · wardrobe_items · saved_outfits · buy_analyses
        feedback · wear_logs · item_challenges · tomorrow_plans
```

## The Intelligence Layer

Every AI feature runs through the same engines instead of its own
logic. Server helpers in `server/src/actions.ts` are authoritative
(they read the durable rows); pure client mirrors in
`client/src/intelligence/` run over the shared store so any surface
can show the same numbers without a round-trip.

```text
                    WearWise Intelligence
                            │
          ┌─────────────────┼─────────────────┐
          ▼                 ▼                 ▼
   Context Engine    Style Engine     Preference Engine
   (focused context  (archetype,      (0–1 weights from
    builders)         colours, fits,   loves / wears /
                      formality…)      “not my style”)
          └─────────────────┼─────────────────┘
                            ▼
                   Recommendation Engine
                   recommend(type, context, …)
                            ▼
                      Scoring Engine
              (configurable weights, 0–100)
                            ▼
                 Confidence + Explanation
              (data-depth confidence; reasons
               built from the actual factors)
                            ▼
                      User Feedback
                 (rating + reason, §12)
                            ▼
                  Personalization Engine
              (taste bias inside buildOutfit)
                            ▼
                Improved Recommendations
```

Key files:

| Engine | Client | Server |
| --- | --- | --- |
| Context | `intelligence/contextEngine.ts` (`getRecommendationContext`, `buildMemory`) | `loadItems` + per-action focused loads |
| Style | `intelligence/styleEngine.ts` (`buildStyleProfile`) | `getStyleProfile`, `getIntelligence.styleProfile` |
| Preference | `intelligence/preferenceEngine.ts` (`computePreferenceWeights`, `preferenceDelta`) | `computePreferenceWeights`, taste bias in `buildOutfit` |
| Recommendation | `intelligence/recommendationEngine.ts` (`recommend`) | `generateOutfit`, `analyzePurchase`, `recommendProducts`, … |
| Scoring | `intelligence/scoringEngine.ts` (`blendScores`, `DEFAULT_WEIGHTS`) | `outfitFactors` (5-factor blend), purchase breakdown |
| Confidence | `intelligence/confidenceEngine.ts` (`computeConfidence`) | `confidenceFor` — shipped on outfit + purchase responses |
| Explanation | `intelligence/explanationEngine.ts` (`buildReasons`) | reasons arrays on `generateOutfit` / `analyzePurchase` |
| Personalization | `intelligence/personalizationEngine.ts` (`describePreferenceEffect`) | `recordFeedback`, `recordDetailedFeedback` |

## Data flow (the loop that matters)

```text
Wardrobe rows → Style DNA + Preference weights + AI Memory
  → Context Engine → Recommendation + Scoring
  → Confidence + Explanation → user sees score, confidence, reasons
  → Feedback (rating + reason) stored in `feedback`
  → Personalization bias changes the NEXT outfit's picks
  → Style Evolution / AI Evaluation make the learning visible
```

## State rules (unchanged, still enforced)

- Outfits store **item IDs only**; deleted pieces drop out at read.
- Analytics, health, ROI, gaps are **derived**, never stored counters.
- `storageService` is the only localStorage gateway (session, theme,
  notification preferences). Durable data lives server-side.
- AI operations report `idle → loading → success → error` via
  `SET_AI_STATE`; the app never freezes on an AI call.

## Product surfaces added by the intelligence upgrade

- **Intelligence hub** (new view): health (9 dimensions, explained),
  AI Confidence, AI Memory, preference weights, Wardrobe ROI league,
  insight feed, Style Evolution, AI Evaluation dashboard, smart
  notifications with per-type toggles, 5-minute onboarding progress,
  Demo Reset, Export My Data, Delete My Data.
- **Stylist**: outfits now show AI Confidence + “Why WearWise
  recommends this”; feedback gained reason chips (Too formal, Don't
  like the color, Perfect…) stored via `recordDetailedFeedback`.
- **Buy/Skip**: verdicts now show Wardrobe ROI + AI Confidence next
  to the existing breakdown.
- **Profile**: Export / Reset Demo / Delete My Data controls, plus
  (2026-12-02) true Delete My Account (password-confirmed; Google
  accounts confirm by typing their email), the AI Scan Settings
  section for the Gemini vision key, and the Google Sign-In
  Settings section for the OAuth client behind "Continue with
  Google" (see the Google sign-in bullet under Security).
- **Ask WearWise**: routes ROI, health, evolution, confidence and
  memory questions to the Intelligence hub; buy questions still route
  to the full purchase pipeline (analysis + duplicates + gaps + ROI).

## Unique Edge wave 2 — six more features (2026-11-28)

The Unique Edge view now holds eleven features ("Eleven things only
your wardrobe knows"), all reading/writing the same wardrobe rows,
no UI redesign, no new state silo:

- **Swap & Lend Circle**: new `loans` table (migration 0011).
  `lendItem` refuses a piece already out; `returnLoan` closes it;
  lending credits are derived at read time (10 per return, +5 on
  time) so they can't drift from history.
- **Wash & Care Coach**: `wardrobe_items.wears_since_wash`
  (migration 0011), bumped on every real wear path and reset by
  `markWashed`; wash interval by garment type, care method/tip by
  material. Existing rows were initialised by migration 0012 to
  `worn_count mod (interval+1)` — WearWise has no wash history for
  them, so a user corrects any piece by marking it washed. Water/₹
  savings from not over-washing are labelled estimates, method
  disclosed in the UI.
- **Event Runway Planner**: new `runway_plans` table (migration
  0011); Placement Week, College Fest, Wedding Week or Trip, 3–7
  days, with zero repeated outfits (`allUnique` computed from the
  actual pairs). Weather per day used the deterministic demo-weather
  seam until 2026-12-02, when the live Open-Meteo bundle replaced
  it (each day now records its weather source). Saved plans re-resolve
  against the live wardrobe at read.
- **Style Time Machine**: derived from real `wear_logs` + feedback,
  bucketed by month — no new table, nothing backfilled. The demo
  seed's logs span one month (Nov 2026), so it opens with one month
  plus staples and grows as the user logs wears.
- **No-Buy Challenge**: new `no_buy_challenges` +
  `resisted_purchases` tables (migration 0011). ₹ saved is only the
  sum of the user's own logged resisted purchases. While a challenge
  runs, Smart Shop is really locked (banner + buy buttons disabled).
- **Rewear Impact Score**: derived from exact wear counts; one
  avoided replacement estimated per 12 rewears of a piece, with
  water/CO₂/₹ conversions that are labelled estimates, method printed
  in the UI.

`deleteMyData` / `resetDemoWardrobe` delete the four new tables;
`exportMyData` includes them. See `docs/DATA-PLAN.md` for the full
per-feature data plan and the sandbox verification of this wave.



## Security & privacy foundations (§22)

- Production authentication (2026-11-16, migration 0008): email +
  password accounts — PBKDF2-HMAC-SHA256 hashes (WebCrypto, 210k
  iterations, random salt) in `profiles.password_hash`; sign-in
  issues a random 256-bit session token, stored only as a SHA-256
  hash in `sessions` (30-day expiry, revoked on logout). Every
  user-scoped action runs `requireAuth`: the session must be live
  and its user must equal the requested `userId` — the `userId` is
  a claim the session backs up, not a credential. The client
  attaches the token automatically (`api.ts` transport layer) and
  revalidates it on load via `getSession`. Accounts created before
  passwords existed are claimed by setting a password at first
  password login; the one-tap demo account stays passwordless,
  is recognised by email + provider, and can never be claimed.
  Login rate limiting landed 2026-11-21 (migration 0009 — see
  AUDIT.md issue 10). Password reset and true account deletion
  landed 2026-12-02 (migration 0013 — see the auth-completion
  bullet below), closing the last open auth items in AUDIT.md.
- All inputs are validated with Zod schemas (lengths, ranges, enums)
  on every action; prices and counts are range-capped.
- Server-side secrets live only in `app_settings` (migration
  0013): the user's own Google Gemini key for the vision scan, and
  (2026-12-02) the Google OAuth client ID / secret / redirect URI
  behind Google sign-in. No action ever returns a secret — settings
  report only whether one is configured (the OAuth client ID,
  public by design, is the one value shown) — and none of it enters
  the client bundle. `.env.example` documents the setup and the
  future server-side variables.
- Uploaded wardrobe photos (2026-11-28, migration 0010): the photo a
  user uploads in Add Clothing is now saved with the item. The client
  downscales it in the browser (longest edge 1200px, re-encoded JPEG)
  and sends base64; the server re-validates the bytes itself —
  magic-byte sniffing for JPEG/PNG/WebP/GIF plus a ~2 MB decoded cap,
  never trusting the claimed file type — and stores them in blob
  storage under a per-user key (`wardrobe-photos/u<userId>/…`). Only
  the key is kept on the row (`wardrobe_items.photo_blob_key`); photo
  URLs are resolved inside session-gated actions (`loadItems`), so a
  photo is only ever visible to the account that uploaded it. The
  photo can be replaced or removed from Wardrobe → Edit (tri-state
  `photo` on `updateItem`: omitted = keep, null = remove, object =
  replace; the old blob is deleted on replace/remove), deleting the
  item deletes its blob, and the wholesale wipes (Delete My Data,
  Demo Reset, real-wardrobe upgrade) delete all of the user's photo
  blobs first. A missing/corrupt blob resolves to no photo and the
  item falls back to its `imageKey` / colour tile — it never breaks
  the wardrobe.
- Upload upgrade (2026-11-30 — bulk + smarter scan + crop/rotate):
  Add Clothing now takes many photos at once (multi-pick, drag-drop
  of several files, or the camera via a `capture` input) into a
  review queue: each entry carries its own editable form, a
  quick-add with its guess values, a skip, and an advisory duplicate
  warning (same category + same colour or a shared distinctive name
  word, computed client-side from the same `listItems` rows — never
  blocking). The starting guess's colour now comes from the photo
  itself: the browser measures the dominant colour from the actual
  pixels (centre-weighted nearest-palette statistics over a 96px
  transform), plus a light/dark read and a pattern read only where
  the pixels support one (solid ≥78% dominant; stripes/checks from
  colour banding across a cell grid; two-colour block) — the review
  screen shows what was measured ("Read from this photo's pixels:
  colour Navy, dark tone, 62% of the frame"). This is pixel
  statistics, not AI recognition: category/material/style still come
  from the unchanged filename/sample fallback (`analyzeClothing`),
  which is also what runs when the pixel read finds nothing useful;
  the guess stays labelled "Starting guess — check & fix before you
  add", every field stays editable, and no confidence score exists.
  Each queue photo can be cropped (drag frame + corner handles) and
  rotated in 90° steps before adding; one transform pipeline
  (`drawTransformed`) renders the editor preview, the pixel read and
  the saved 1200px JPEG, so what is cropped is exactly what is
  measured and stored, and applying a crop re-measures the colour
  (fields the user already corrected by hand are not overwritten).
  No schema change and no new actions were needed: `addItem` already
  accepted the photo, and the queue is client state over the same
  wardrobe rows.
- Export My Data returns wardrobe + outfits + analyses + feedback as
  JSON, plus a `photos` section listing each saved photo with the
  piece it belongs to and a link to the stored image; Delete My Data
  permanently removes all wardrobe-related rows and the stored
  photos with them (account kept so the user can re-seed or start
  fresh).
- Live weather (2026-12-02): the fixed 24°C demo card is replaced by
  real weather from Open-Meteo (free, no key) for Pune
  (18.52, 73.86). `getWeatherBundle` in the actions fetches current
  conditions + an 8-day daily forecast (Asia/Kolkata), caches the
  bundle server-side in `app_settings` for 30 minutes, and every
  consumer reads the same bundle: `getWeatherOutfit` (Weather
  Stylist + the dashboard forecast strip), `getTomorrowPlan` /
  `setTomorrowPlan` (Tomorrow, Laid Out) and `generateRunwayPlan`
  (each runway day records its weather source). The outfit engine's
  weather band (Cold/Cool/Warm/Hot/Rainy) is derived from the real
  temperature and rain probability, so picks genuinely change with
  the sky. Every surface labels the reading: "Live weather —
  Open-Meteo · fetched <time>" when live. When the fetch fails and
  no usable cache exists, the bundle falls back to the old demo
  readings and `source: "demo"` renders as a demo label everywhere —
  the fallback is never presented as live; a stale-but-real cached
  reading keeps `source: "live"` with its true fetch time.
- Real AI scan (2026-12-02): `analyzeClothing` now accepts the
  uploaded photo. When a Gemini API key is configured, the photo
  goes to Google Gemini vision (`gemini-2.5-flash`,
  `generateContent`) and the result is its real reading — category,
  colour, pattern, material, style, fit, season, formality and a
  typical ₹ price — with every field snapped to the app's own
  taxonomy so it lands cleanly in the editable review form
  (`source: "vision"`). Without a key, or when the call fails, the
  previous behaviour is untouched (pixel-measured colour in the
  browser + filename/sample guess, `source: "guess"`), and the form
  is labelled from the source — "Detected by Gemini vision" vs
  "Starting guess" — with no fake confidence either way. The key is
  managed in Profile → AI Scan Settings (`getVisionSettings` /
  `saveVisionKey` / `removeVisionKey`): it is verified against
  Google before being stored, lives only in `app_settings`, and is
  never returned to the client. Until a key is saved, no vision call
  can run — the integration is wired and the fallback verified, the
  first real detection awaits a key.
- Auth completion (2026-12-02, migration 0013): (a) `deleteAccount`
  — true account deletion. After password confirmation it deletes
  the profile, every session, and all user data (wardrobe + stored
  photo blobs, saved outfits, analyses, feedback, wear logs,
  challenges, tomorrow plans, loans, no-buy challenges, resisted
  purchases, runway plans) plus the email-keyed login/reset attempt
  rows, and returns a per-table report of exactly what was deleted.
  The shared demo account refuses deletion (it has no password).
  (b) Password reset — `requestPasswordReset` mints a 6-digit code
  (only its SHA-256 hash is stored in `password_resets`; 10-minute
  expiry, single-use) and queues the email through the user's own
  agent via the connected Gmail account (`users.messages.send`);
  the response is the same generic success for real, unknown and
  demo emails. Standalone email (2026-12-03): where there is no
  agent (the Render deploy), the same action sends the code
  through Resend instead — a plain `fetch` POST to
  `https://api.resend.com/emails`, no new dependency — when Email
  Settings are configured, and records `no-email-channel` on the
  reset row when they aren't (the code exists, nothing can mail
  it). The send outcome is recorded on `password_resets.delivery`
  (`resend:<message id>` / `resend-failed`), never exposed in the
  response. Credentials are managed in Profile → Email Settings
  (`getEmailSettings` / `saveEmailSettings` /
  `removeEmailSettings`): a sending-only Resend API key + From
  address in `app_settings` (no new migration); the key is stored
  server-side only, never returned, and is verified against
  Resend before a new one is stored (an intentionally empty POST
  — Resend authenticates before validating, so a live sending key
  answers 422 and a bogus one 401). Honest status: settings,
  refusals and the generic-response/lockout behaviour are
  sandbox-verified, but live delivery is NOT — no Resend account
  or verified domain exists yet, and Resend only delivers to real
  recipients from a verified domain, so the end-to-end reset on a
  standalone deploy waits on vesh.in being bought and verified
  with Resend. `resetPassword` redeems the code: sets the new
  PBKDF2 hash, deletes the code, clears the login + reset counters
  and ends every session for the account. Verification attempts
  throttle exactly like login (5 failures in 15 minutes locks that
  email's resets for 15 minutes) in their own `reset_attempts`
  table, and every reset error is generic. Login rate limiting,
  PBKDF2 hashing and 30-day sessions are unchanged.
- Google sign-in (2026-12-02, migration 0014): "Continue with
  Google" on the login screen runs the standard OAuth 2.0
  authorization-code flow, server-side. `startGoogleAuth` mints a
  random state + nonce — only the state's SHA-256 hash is stored
  (`google_oauth_states`, 10-minute TTL, single-use) — and returns
  Google's authorization URL; the browser goes to Google and Google
  returns to the configured redirect URI, which is the app page
  itself (on the public standalone site, its home address, e.g.
  https://vesh.in/ — it must be registered word-for-word as an
  Authorized redirect URI in Google Cloud Console). The client
  picks `?code=…&state=…` off the address on load and hands both to
  `googleSignIn`, which consumes the state, exchanges the code at
  Google's token endpoint with the server-side client secret, and
  verifies the returned ID token WITH Google: the tokeninfo
  endpoint validates the signature and expiry, and the server then
  checks the audience (this app's client ID), the issuer
  (accounts.google.com), that the email is Google-verified, and the
  nonce. The email/name come only from that verified token — never
  from the client. On a verified email: an existing account signs
  in as-is (a password account gains `profiles.google_sub` as its
  Google link and keeps password login; a later Google sign-in with
  a different Google subject for that email is refused), a new
  email creates a Google account (`auth_provider = "google"`, no
  password) seeded by the same `seedNewAccount` register uses, and
  either way a normal 30-day server session is issued. The demo
  account can never be claimed or linked via Google. Security
  carries over: failed callbacks count toward a shared rate-limit
  bucket in `login_attempts` (5 in 15 minutes locks Google sign-in
  for 15 minutes), a verified email's own login lockout is honoured
  (Google can't bypass it), every callback error is one generic
  message, and logout revokes the session as usual. Two takeover
  holes the new account type would have opened are closed: password
  login's pre-auth claim branch refuses Google accounts (they have
  no hash to claim), and password reset won't set a password on a
  Google-only account; Google accounts confirm account deletion by
  typing their email instead of a password. Credentials are managed
  in Profile → Google Sign-In Settings (`getGoogleSettings` /
  `saveGoogleSettings` / `removeGoogleSettings`); until they're
  saved, the login button shows "Google sign-in isn't set up yet".
  Honest status: the flow, state/nonce handling, the live code
  exchange and every refusal path are built and sandbox-verified,
  but NO real Google sign-in has run yet — no Google Cloud OAuth
  client exists. The first real sign-in needs a free Google Cloud
  OAuth client (Web application) whose client ID + secret are saved
  in the app and whose Authorized redirect URI is the app's page
  address; the positive verified-token path (create / link /
  session on a real Google identity) is implemented but explicitly
  unverified until then.
- Owner lockdown of the global secrets (2026-12-03, audit C1,
  migration 0015): the provider secrets in `app_settings` are
  app-wide, so they now belong to exactly one account — the owner.
  `getOwnerId` resolves the owner from the `owner_user_id` setting;
  when it's absent it adopts (and records) the earliest non-demo
  password account, so an existing install gains an owner with no
  manual step, and `register` calls `claimOwnershipIfFree`, so on a
  fresh install the first password account to register claims
  ownership. The demo account can never be owner. All six
  save/remove settings actions (`saveVisionKey` / `removeVisionKey`,
  `saveGoogleSettings` / `removeGoogleSettings`, `saveEmailSettings`
  / `removeEmailSettings`) plus `saveGrievanceContact` run
  `requireOwner`: live session + owner account + the owner's account
  password re-entered (the deleteAccount confirmation pattern) — a
  hijacked session alone can't rotate the secrets. Non-owners
  (demo included) still call the settings GETs but receive only
  configured/not-configured state (`isOwner: false`, value fields
  blanked); the Profile forms render only for the owner. Provider
  verification is unchanged (Gemini key checked with Google, Resend
  key probed against Resend, both before storing; secrets never
  returned). `saveGoogleSettings` additionally allowlists the
  redirect URI (`isAllowedRedirectUri`): only `https://vesh.in`
  (and subdomains) or localhost — any other origin is refused, so a
  swapped OAuth client can't redirect sign-ins elsewhere. Every
  successful change is written to `config_audit_log` (actor, change,
  time — never a secret value) and is readable only by the owner
  via `getConfigAuditLog`, surfaced in Profile → Owner —
  Configuration Audit Log. `unlinkGoogle` clears a caller's own
  `profiles.google_sub` (previously set-only); a Google-only
  account (no password) can't unlink, since Google is its only
  sign-in. Deleting the owner account releases ownership (the
  setting is cleared; the next earliest password account is
  adopted on next consult).
- Privacy Policy + Terms (2026-12-03, audit C2): the footer's old
  toast buttons are now real in-app pages (`privacy` / `terms`
  views, reachable signed-out). The Privacy Policy is written for
  the DPDP Act 2023: data collected + purposes, Data Principal
  rights (access → Export My Data, correction → in-app editing,
  erasure → Delete My Data / Delete Account, grievance → Grievance
  Officer), retention, 18+ children's-data rule, the processors and
  exactly what each receives (Gemini: scan photos when keyed;
  Google: identity for sign-in; Resend/Gmail: name + email + code;
  Open-Meteo: city-level weather lookup), transfers outside India,
  and Indian governing law / Pune jurisdiction. The grievance
  contact is the `grievance_email` app setting served by
  `getGrievanceContact`; until the owner sets a real inbox it
  defaults to the placeholder `grievance@vesh.in` and the policy
  page flags it as a placeholder next to the address. Terms cover
  the service, acceptable use, user content ownership, the app's
  honest AI labels, a trademark/affiliate disclaimer for catalogue
  brands and retailer links, and styling-guidance-not-advice.
  Signup now requires the consent checkbox + an 18+ confirmation;
  `register` refuses without either and records the acceptance in
  `profiles.consent_at`. The public landing page's stale FAQ /
  llms.txt copy was corrected the same day (scan = real Gemini
  vision when keyed, weather = live Open-Meteo; catalogue prices
  carry their November 2026 check date) — that page is a separate
  artifact (`wearwise-landing-page`) and needs its own republish
  for the corrected copy to go live.
- Email verification at registration (2026-12-03, audit H4/H1,
  migration 0015): `register` no longer returns a session. It
  creates the account with `profiles.email_verified = 0`, seeds the
  wardrobe, mints a 6-digit code into `email_verifications` (same
  machinery as password reset — SHA-256 hash only, 10-minute
  expiry, single-use, 60-second resend floor) and emails it through
  the same `deliverCodeEmail` channel reset uses (agent Gmail on
  the hosted app, Resend on standalone when configured). `login`
  refuses an unverified account with the generic credential failure
  (correct password or not — nothing reveals the account exists);
  `verifyEmail` redeems the code, sets `email_verified = 1` and
  issues the first session; `resendVerificationCode` is generic
  for every input. Duplicate emails get the identical `{ok:true}`:
  a verified (or demo/Google) account is left untouched, while an
  unverified password account is treated as the same person
  restarting signup (name/password/consent refreshed, fresh code).
  A racing duplicate insert that hits the email unique constraint
  lands on the same generic response. Registration is throttled in
  `register_attempts`: per email (`reg:<email>`, 5 in 15 minutes →
  15-minute lock) and through a server-wide bucket (`reg:global`,
  cap 50) — the action runtime exposes no client IP to actions, so
  the brief's per-IP dimension is enforced as this global cap
  alongside the per-email lock. Verification-code entries throttle
  per email (`verify:<email>`, same 5/15 rule). Existing accounts
  are unaffected (`email_verified` defaults to 1 in the migration;
  Google sign-ins are verified by Google, and a Google link also
  verifies a still-unverified password account). The demo account
  never goes through verification.
- Next-tier auth & abuse fixes (2026-12-03, migration 0016 —
  hacker + lawyer audit H2/H3/H9):
  - **Reset-request throttling (H2).** `requestPasswordReset` mints
    at most 5 codes per email per rolling hour (counter
    `resetreq:<email>` in `app_settings`), and while a code for the
    email is still live it is never re-minted or re-emailed — the
    request returns the same generic success and sends nothing, so
    reset requests can no longer email-bomb an address, kill an
    in-flight code, or spawn an agent Gmail task per request. The
    redeem-side lockout and generic errors are unchanged. The
    brief's per-IP dimension is, as with registration, not directly
    available (no client IP reaches actions); the per-email cap is
    the enforceable dimension and is what an email-bombing attack
    actually needs.
  - **Google callback lockout split per state (H3).** Callback
    failures no longer count against one shared bucket. Each
    callback's failures count against a bucket keyed by the hash of
    the state it presented (`gcb:<state hash prefix>` rows in
    `login_attempts`): five failures lock only that bucket, and a
    legitimate user always arrives with a fresh state, so forged
    callbacks can't lock Google sign-in for everyone. A verified
    email's own login lockout is still honoured after verification.
    `startGoogleAuth` (unauthenticated) is throttled server-wide:
    at most 30 flow starts per rolling hour (counter
    `googleauth:starts`) — the same server-wide-window workaround
    registration uses, since no client IP is exposed. State/nonce/
    token verification behaviour is unchanged.
  - **Password change, sign out everywhere, Google delete code
    (H9).** `changePassword` requires the current password (wrong
    entries count toward the per-email login lockout), replaces the
    PBKDF2 hash, and revokes every OTHER session — the caller's
    session survives. `signOutEverywhere` deletes ALL of the
    account's sessions, the caller's included. Google-only accounts
    (no password) can no longer delete by typing their email:
    `requestDeleteAccountCode` emails a fresh 6-digit code (its own
    `delete_codes` table, migration 0016 — same hashed, 10-minute,
    single-use rules, so a deletion code can never double as a
    reset or verification code), and `deleteAccount` requires it,
    with wrong codes throttled per email (`delcode:<email>`, 5 in
    15 minutes). Password accounts keep the password confirmation.
    Profile gained an "Account security" section (change password +
    sign out everywhere) and the Google code flow in the delete
    confirmation.
- Next-tier scan, quota and honesty fixes (2026-12-03 — hacker +
  lawyer audit H7/H8/H5/M7; no migration — counters reuse
  `app_settings`):
  - **Vision budget (H7).** The owner's one global Gemini key
    serves every account, so `analyzeClothing` and
    `analyzeOutfitPhoto` share a per-account budget: at most 20
    vision calls per account per UTC day (`visionday:<userId>:<date>`
    counter) with a 15-second cooldown between calls
    (`visionlast:<userId>`). The demo account is capped like any
    other. H-NEW4 (2026-12-05) adds two bounds claimed in the same
    atomic statement as the per-account counter, so a refused call
    consumes no budget anywhere: a server-wide 200 calls/day
    (`visionglobal:<date>`, 10x one account's cap, shown with
    today's use in Profile → AI Scan Settings via
    `getVisionSettings`), and a 5-calls/day sub-budget per demo
    session (`visiondemo:<sessionTokenHash>:<date>`, keyed by the
    session-token SHA-256 hash, never the token) so one demo
    sign-in can't starve the shared demo pool — at least four
    distinct demo sessions can each scan a few photos before the
    pool itself binds. A call is counted just before it is made — it is the
    call itself that spends quota. At the cap (or inside the
    cooldown) no Gemini call is made: the scan returns its starting
    guess and Snap & Style its sample/style score, each with the
    reason stated in `providerNote` ("Daily AI scan limit
    reached…"), never a silent downgrade.
  - **Per-account quotas + retention (H8).** Hard caps with clear
    refusal messages: 500 wardrobe items (`addItem`), 200 saved
    outfits (`saveOutfit`), 50 runway plans
    (`generateRunwayPlan`); `startGoogleAuth`'s server-wide cap is
    under H3 above. Append-only tables are retention-trimmed to
    each account's newest rows after writes: 200 buy analyses,
    1,000 feedback rows, 2,000 wear logs (`trimUserRows`). No
    CAPTCHA and no invite gate were added — registration throttling
    (0015) is the abuse control there.
  - **Janitor (H8).** `runJanitor` deletes expired sessions,
    expired Google OAuth states, expired reset / verification /
    deletion code rows, throttle rows whose window and lock have
    both passed, and stale `app_settings` counters (old vision-day
    keys, expired reset-request / Google-start windows). It runs
    lazily from `register` / `login` / `demoLogin` / `getSession`
    via `maybeRunJanitor`, at most once per 10 minutes per server
    process — no cron — and every delete is idempotent, so racing
    processes are harmless. Housekeeping failures are swallowed so
    they can never block an auth action.
  - **Snap & Style honesty (H5).** The uploaded outfit photo is
    now sent with the score request (same validated photo shape as
    the clothing scan; downscaled in the browser first). When a
    Gemini key is configured, `geminiOutfitScore` reads the photo
    itself and the breakdown + analysis describe the photographed
    outfit (`source: "vision"`). With no photo, no key, a capped
    budget or a failed vision call, the result is the sample/style
    score for a look assembled from the user's wardrobe
    (`source: "sample"`) and `providerNote` says so plainly. The
    UI badges every result with which path produced it; no copy
    claims a photo was analysed when it wasn't. The photo is never
    stored by this action.
  - **Trademark / affiliate disclaimer + price dates (M7).** The
    Terms of Service carry a "Brands, prices and retailer links"
    section: brand and product names are trademarks of their
    owners, WearWise is not affiliated with or endorsed by them,
    purchases are with the retailer, and the catalogue links are
    plain links — no affiliate code, no commission. Catalogue
    price surfaces (landing brands section, Buy-or-Skip intro,
    Smart Shop intro) state that prices were checked in
    November 2026 and that the retailer's live price may differ.
- Medium-tier fixes (2026-12-03, migration 0017 — hacker +
  lawyer audit M1/M2/M3):
  - **Lockout escape hatch (M1).** The per-email login and reset
    lockouts (5 failures in 15 minutes → 15-minute lock) were a
    hard refusal, so anyone who knew a victim's email could keep
    re-locking it. Two new public actions reuse the existing code
    machinery: `requestUnlockCode` emails a 6-digit code (its own
    `unlock_codes` table — hashed, 10-minute, single-use, same
    delivery channel) only when a real password account exists
    AND the email is actually locked out, and `redeemUnlockCode`
    clears BOTH lockout counters (`login_attempts` +
    `reset_attempts`) for the email. It never signs anyone in and
    never touches the password — the normal login must still
    succeed afterwards. Minting is throttled exactly like reset
    requests (5 per rolling hour, a live code is never
    re-minted; counter `unlockreq:<email>`), wrong codes throttle
    per email (`unlock:<email>`, 5 in 15 minutes), and both
    actions keep the generic-response rules — the request always
    answers the same success, so nothing reveals whether an
    account exists or is locked. No CAPTCHA (none is available).
    The login modal offers the hatch when the lockout error
    shows, and from the reset view when reset attempts lock.
  - **Secrets encryption at rest (M2).** The three provider
    secrets (`gemini_api_key`, `google_oauth_client_secret`,
    `resend_api_key`) are stored as AES-256-GCM ciphertext
    (`enc:v1:<iv>:<ciphertext+tag>`) under a key derived from the
    `VESH_SETTINGS_KEY` environment variable. Action code is
    forbidden from reading the environment, so the cryptography
    lives in the privileged host module
    (`server/src/privileged.ts`, contracts in `SecretContracts`):
    actions hand plaintext in and get ciphertext out via
    `ctx.executePrivileged`, and the env key never enters the
    action worker, the database or any response. All secret reads
    and writes route through `getSecretSetting` /
    `setSecretSetting`; reads decrypt transparently, pass legacy
    plaintext through (existing keys keep working), and re-store
    plaintext values encrypted on first read when a key is
    available — installs migrate themselves. An undecryptable
    value (wrong/rotated env key) reads as "not configured".
    When no env key is set, storage stays plaintext (the old
    behaviour) and the three settings GETs report
    `secretsEncrypted: false`, which Profile renders as an honest
    owner-facing warning in each provider-settings section.
    Owner gating (C1) is unchanged.
  - **Complete, transactional delete + full export (M3).**
    `deleteAccount`'s ~25 database deletes now run as ONE
    `db.batch` — a single transaction, so a mid-sequence failure
    rolls everything back instead of stranding a half-deleted
    account. (Photo blobs are deleted first: blob storage has no
    transactions, so a blob failure leaves the account fully
    intact, never the reverse.) The batch also sweeps the
    per-email throttle/request-window rows keyed by the address.
    The per-table report is counted before the batch and stays
    exact. `exportMyData` now includes `wearLogs`,
    `itemChallenges`, `tomorrowPlans` and the profile's
    `styleNotes` (previously omitted). `deleteMyData` now also
    clears the email-keyed rows for the account's address —
    `login_attempts`, `reset_attempts`, `password_resets`,
    `email_verifications`, `delete_codes`, `unlock_codes`, the
    per-email `register_attempts` buckets and the reset/unlock
    request-window counters — which previously only
    `deleteAccount` cleared. The demo account is still refused.
- Medium-tier fixes, second half (2026-12-03, no migration —
  hacker + lawyer audit M4/M5/M6/M8):
  - **Wear-count anti-farming (M4).** A piece counts at most
    once per UTC day across every wear flow, keyed on the
    `last_worn_at` the flows already maintain
    (`wornAlreadyToday`). `wearOutfit` skips pieces already
    counted today and reports `counted` / `alreadyWornToday` /
    an honest message (a fully-deduped call writes no feedback
    row); `logWear` still records its wear-log row (the social
    context is real) but does not move the counts twice, and
    its message says so. `logChallengeWear` is unchanged — its
    challenge-row dedup was already correct, and because it
    also maintains `last_worn_at`, a challenge wear satisfies
    the piece's day for the other flows too.
    `logResistedPurchase` counts the same label
    (case-insensitive) at most once per day per challenge, so
    the No-Buy "₹ saved" total can only grow by genuinely
    distinct daily temptations.
  - **Product-link validation (M5).** `addItem` and
    `updateItem` share the `productUrlArg` schema: a trimmed
    string that must parse as an `http:`/`https:` URL (empty /
    null = no link), refused otherwise with a clear message —
    `javascript:`, `data:`, protocol-relative and bare-text
    values can no longer be stored. `updateItem` also accepts
    `brand` / `retailer`, and the edit dialog exposes all
    three. The client renders a stored link only through
    `safeHttpUrl()` (`ItemCard`), so a legacy row written
    before the check degrades to no-link instead of emitting
    a dangerous href; the edit dialog opens such a value as an
    empty field, so saving clears it.
  - **Profile correction, retention, breach process (M6).**
    New `updateProfile` action: the session's own name +
    style notes (limits mirror registration's), rendered as
    Profile → "Your Profile — Name & Style Notes"; email is
    the read-only sign-in identity and the password keeps its
    H9 flow. `getProfile` now also returns `styleNotes` for
    the form. Retention is policy + mechanism: the janitor
    (H8) already purged expired sessions / OAuth states / code
    rows and stale throttle rows; it now also sweeps
    `visionlast:` cooldown stamps older than two days and
    trims `config_audit_log` to its newest 500 entries, and
    the Privacy Policy's retention section states every period
    the janitor and the H8 trims enforce. The Privacy Policy
    also documents the breach procedure: the Grievance Officer
    email is the incident contact; on a breach — contain
    (revoke sessions/codes), assess, notify the Data
    Protection Board of India and every affected user by email
    without undue delay, record and fix the root cause.
  - **Other people's data (M8).** Borrower names (Swap &
    Lend), audiences and locations (Repeat Radar) are third
    parties' personal data entered by the user. The lend form
    and the Radar audience entry carry a minimal-data notice
    (first name / nickname / group label only, only what the
    person is comfortable with, stays in the account, never
    contacted), and the Privacy Policy's "Data about other
    people" section sets out the user's responsibility for a
    fair basis, our processing limits, and removal via the app
    or the Grievance Officer.

## Performance (§30)

- Selectors are pure and memoized by React Query's cache; the
  Intelligence hub is two queries (`getIntelligence`,
  `getWardrobeROI`), not per-widget calls.
- Lists are capped server-side; ROI renders top 8 with an explicit
  “show all” instead of paginating silently.
