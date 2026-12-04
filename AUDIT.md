# Vesh — Senior Technical Audit (2026-11-15; auth update 2026-11-16)

Method: the real code was inspected, not the intended architecture —
`client/src/App.tsx` (3,888 lines), `server/src/actions.ts` (3,022 lines,
50 typed actions), schema + 7 migrations, models/store/services/
intelligence/ai/analytics layers. Typecheck: client and server both
clean under `strict` + `noUncheckedIndexedAccess`. Zero TODO/FIXME
markers in the codebase.

## System map

```text
User
 ↓
React client — 14 views in one App.tsx shell; WearWiseProvider
   (Context + useReducer) hydrates shared models from React Query
 ↓
Services (wardrobe / ai / shopping / weather / storage — the only
   localStorage gateway) → typed action client (api.ts)
 ↓
Server actions (60, all Zod-validated; user-scoped ones require a
   live server session since the 2026-11-16 auth pass — see issue 1)
   Intelligence helpers: outfitFactors, computePreferenceWeights,
   confidenceFor, roiForItem, computeGaps
 ↓
SQLite via Drizzle — profiles · wardrobe_items · saved_outfits ·
   buy_analyses · feedback · wear_logs · item_challenges ·
   tomorrow_plans · loans · no_buy_challenges · resisted_purchases ·
   runway_plans · sessions · login_attempts · password_resets ·
   reset_attempts · app_settings (user_id indexed as of migration
   0007; auth/reset/settings tables added 0008/0009/0013)
 ↓
External: Meta Catalog (build-time snapshot for the real branded
   seed/catalogue) · Open-Meteo live weather (runtime, cached
   30 min) · Google Gemini vision (runtime, only when the user has
   saved a key) · Gmail via the user's agent (password-reset codes
   on the hosted app) · Resend (password-reset codes on standalone
   deploys, only when a key is configured in Email Settings)
```

## Vesh Technical Health

```text
Overall Architecture:    7/10
Code Quality:            7/10
AI Architecture:         7/10
Recommendation Engine:   8/10
Security:                7/10
Performance:             7/10
UX:                      8/10
Mobile Readiness:        8/10
Scalability:             5/10
Startup Readiness:       6/10
```

## AI capability matrix (§4) — honest classification

| Feature | Class |
| --- | --- |
| Outfit Generator, Remix, Transformer, Weather Stylist picks | ALGORITHMIC INTELLIGENCE (5-factor deterministic scoring + feedback taste bias) |
| Style DNA, Preference weights, AI Memory | ALGORITHMIC INTELLIGENCE (derived from rows + feedback) |
| Buy/Skip, Duplicate Detector, What-If, Gap Analysis, ROI, Health, Insights, Dead Stock, Colour Season, Repeat Radar, 7 Ways | ALGORITHMIC INTELLIGENCE |
| Smart Shopping | ALGORITHMIC INTELLIGENCE over a real catalogue snapshot |
| Ask Vesh | ALGORITHMIC INTELLIGENCE (intent router over the real engines) |
| Clothing scan | REAL VISION when a Gemini key is configured (2026-12-02) — Gemini reads the photo's category/colour/pattern/material/style/season, result labelled "Detected by Gemini vision", still fully editable. Without a key: MOCK AI starting guess as before, except the colour (and pattern, where supported) is MEASURED from the photo's actual pixels in the browser (dominant-colour statistics, centre-weighted) — real pixel measurement, not vision AI; the rest still comes from the filename/sample fallback. No key exists yet, so the live vision call is wired + the key check verified against Google, but the first real detection is unverified |
| Snap & Style | REAL VISION when a Gemini key is configured (2026-12-03, audit H5) — the uploaded photo itself is sent to Gemini and scored; otherwise MOCK AI sample/style score for a wardrobe look, labelled as such in every result (never presented as a photo read) |
| Weather reading | LIVE DATA (2026-12-02) — real Open-Meteo current conditions + 8-day forecast for Pune, cached 30 min server-side, labelled "Live weather — Open-Meteo" with its fetch time; the old demo reading survives only as a labelled fallback when the live call fails |
| Real LLM / embeddings | INCOMPLETE by design — provider seams exist (`ai/providers.ts`), Tier 4. Vision is no longer in this row: it landed key-gated via Gemini (above) |

No feature claims REAL AI. Nothing in the UI presents a mock as real.

## Feature completeness (§16, condensed)

READY (UI + logic + data + error states): Wardrobe CRUD, Outfit
Engine, Feedback loop, Style DNA, Analytics, Gaps, Buy/Skip,
Duplicates, What-If, Smart Shop, Packing, Repeat Radar, 7 Ways,
Dead Stock, Tomorrow Plan, Colour Season, Intelligence hub,
Export/Delete/Reset.
PARTIAL: Scan (real vision only once a Gemini key is saved — none
is yet), Snap & Style (real vision only once a Gemini key is
saved — none is yet; the sample/style fallback is labelled),
Onboarding (checklist in Intelligence hub, not a first-run
wizard).
MOCK (labelled): Snap & Style without a key, scan-without-a-key,
weather fallback.
BROKEN: none found. MISSING: clear-AI-memory — **added in this
audit pass**. Production auth — **added 2026-11-16** (issue 1).
Password reset + true account deletion — **added 2026-12-02**
(issue 12).

## Critical issues

1. ~~**Demo auth + client-supplied `userId` (IDOR-shaped)**~~
   **FIXED 2026-11-16 (production auth pass).** Login is now email +
   password: passwords are PBKDF2-HMAC-SHA256 hashes (WebCrypto,
   210,000 iterations, random salt — action code is runtime-neutral,
   so no Node host modules) and sign-in issues a random 256-bit
   session token whose SHA-256 hash alone is stored (migration 0008,
   `sessions` table, 30-day expiry, server-side revocation on
   logout). All 49 user-scoped actions pass through `requireAuth`:
   the session must be live and its user must equal the requested
   `userId`, which is now a claim the session has to back up, never
   a credential. The client attaches the token automatically at the
   transport layer (`api.ts`); the one-tap demo account remains
   passwordless by design and is recognised by email as well as
   provider, so password login can never claim it. Pre-auth accounts
   are claimed by setting a password at first password login.
   Verified against the sandbox: register/login/logout lifecycle,
   wrong-password and duplicate-email rejection, no-token rejection,
   and cross-account token rejection (demo token vs another user's
   rows). Login rate limiting (issue 10) landed 2026-11-21;
   password reset and true account deletion landed 2026-12-02
   (issue 12) — the auth list is now closed.
2. ~~`outfitCount` was partly invented~~ **FIXED in this pass.**
   `loadItems` added `min(14, wornCount/3)` to the real saved-outfit
   count and the result was displayed as "N outfit pairings" and fed
   ROI ("potential outfits"), insights ("anchors N pairings"),
   dead-stock copy and versatility scoring. Now counted from the
   rows: saved-outfit appearances + colour-compatible cross-slot
   pieces. Health's outfit-potential dimension, which multiplied the
   old count by an arbitrary 6, is now pairing coverage (avg
   pairings ÷ possible pairings).

## High priority issues

3. ~~No "Clear AI Memory / Reset personalization" control~~ **FIXED
   in this pass.** §13 requires it; only full data deletion existed.
   New `clearAiMemory` action deletes only `feedback` rows
   (preference weights, learned Style DNA line, Style Evolution and
   AI Memory all derive from that table, so they reset truthfully);
   wired through `aiService` with a confirm flow in the Intelligence
   hub's data section.
4. ~~Explanation Engine explained empty outfits~~ **FIXED in this
   pass.** `generateOutfit` on an empty wardrobe returned reasons
   claiming "Formality and pieces land right for {occasion}" for a
   zero-piece outfit. It now returns one honest reason naming what's
   missing (Journey 6).
5. ~~No indexes on `user_id`~~ **FIXED in this pass** (migration
   0007). Every query in the app filters by `user_id`; at 10k users
   × dozens of rows, unindexed scans on 7 tables would be the first
   database bottleneck.
6. **Two monolith files.** App.tsx (3,888 lines, 14 views + landing +
   shared components) and actions.ts (3,022 lines, 50 actions +
   engines + seed data). They typecheck and work, but they are the
   top maintainability risk: merge conflicts, slow review, and the
   reason small fixes touch giant files. Recommended split (views
   out of App.tsx; engines out of actions.ts) is mechanical and
   should be its own change, not bundled into a feature pass.
7. **Client/server engine duplication.** `client/src/intelligence/`
   mirrors server formulas (confidence, preference weights, health)
   so surfaces can render without a round-trip. The server is
   authoritative, but nothing mechanically prevents drift — the
   feedback-reason parsing bug fixed in the previous pass was
   exactly this failure mode. Mitigation today: formulas documented
   as mirrors in ARCHITECTURE.md. Real fix: generate the client
   engines from the server module or accept server-only numbers.

## Medium priority issues

8. **Scoring weights are literals, not configuration.** The brief's
   "keep scoring configurable" is half-met: client
   `scoringEngine.DEFAULT_WEIGHTS` exists, but the authoritative
   server blend in `outfitFactors` hardcodes 25/25/15/20/15.
9. **`loadItems` cost.** Every list-style action loads all wardrobe
   rows + all saved outfits and computes pairings in O(n²) over the
   wardrobe. Fine at demo scale (24–200 pieces); at 1,000+ pieces
   per user it needs the pairing count computed once per request
   (already the case) and eventually cached per wardrobe version.
10. ~~**No rate limiting / observability.**~~ **Login rate limiting
    FIXED 2026-11-21; observability still open.** `login` now counts
    failed sign-ins per lowercased email in a dedicated
    `login_attempts` table (migration 0009 — its own table, not
    fields on `profiles`, so addresses with no account throttle
    too): 5 failures within 15 minutes locks the email for 15
    minutes, the lock is checked before PBKDF2 verification, the
    counter update is a single atomic upsert (simultaneous failures
    can't undercount), a successful sign-in clears the row, and
    failed first-login claims count as failures. Credential errors
    are unified: unknown email and wrong password return the
    identical "Incorrect email or password — try again.", and the
    locked message ("Too many sign-in attempts — try again in a few
    minutes") is the same for known, unknown and locked accounts,
    so a response never reveals whether an account exists.
    `demoLogin` (passwordless by design) and `register` are
    untouched. Verified against the sandbox: 5 wrong passwords →
    6th attempt refused even with the correct password; after the
    15-minute lock expired (real wait) the correct password signed
    in again; 5 failures against a non-existent email produced the
    same generic message throughout and then the same locked
    message; 5 simultaneous failures still locked the account;
    4 failures → success → 4 failures → success (the counter
    resets); demo login and the register/login/logout/getSession
    lifecycle unaffected. The claim-path failure branch shares
    `recordLoginFailure` with the verified wrong-password branch
    but was not exercised live — no pre-auth (hash-less, non-demo)
    account exists in the sandbox to claim. Still open from this
    issue: structured logging / observability beyond the client
    error boundary, and throttling for actions other than `login`.
11. **Bundle is one file** (~787 KB HTML with inlined assets at last
    build). No route-level lazy loading; phone first paint pays for
    every view. Split by view when the monolith split (issue 6)
    happens.
12. ~~**Delete account ≠ delete data.**~~ **FIXED 2026-12-02.**
    `deleteMyData` still keeps the profile row deliberately (so
    Reset Demo works), and it is now joined by a true
    `deleteAccount`: password-confirmed, it deletes the profile,
    every session, all wardrobe rows + stored photo blobs, saved
    outfits, analyses, feedback, wear logs, challenges, tomorrow
    plans, loans, no-buy challenges, resisted purchases and runway
    plans, plus the email-keyed attempt rows, and returns a
    per-table deletion report. The demo account refuses (no
    password). The same pass added password reset: 6-digit emailed
    codes (SHA-256 hash only, 10-minute expiry, single-use) sent
    via the user's Gmail through their agent, generic responses
    that never reveal account existence, and reset attempts
    throttled like login (5 in 15 minutes → 15-minute lock) in a
    separate `reset_attempts` table. Verified in the sandbox:
    deletion report + dead session + generic login failure after;
    demo deletion refused; wrong reset codes refused generically
    ×5 then locked; the original password untouched by failed
    resets. NOT verified: the emailed-code happy path (the code
    exists only inside the email the agent sends — delivery via
    the spawned Gmail task was not observable from the sandbox)
    and the live Gemini vision call (no API key exists yet; the
    key-verification call was verified against Google with a
    deliberately invalid key, which Google rejected).

**Google sign-in — added 2026-12-02 (post-audit feature pass, not a
ranked issue).** "Continue with Google" runs the standard OAuth 2.0
authorization-code flow server-side (`startGoogleAuth` /
`googleSignIn`): a random state + nonce (only the state's SHA-256
hash stored, migration 0014, 10-minute single-use), a code exchange
at Google's token endpoint with the server-side client secret, and
ID-token verification WITH Google (tokeninfo validates signature +
expiry; the server then checks audience = this app's client ID,
issuer, verified email and the nonce). The identity comes only from
the verified token. A verified email signs into its existing
account (a password account is linked via `profiles.google_sub`
and keeps password login), creates + seeds a Google account when
new, and can never claim or link the demo account. Callback
failures rate-limit exactly like login (a shared bucket in
`login_attempts`; a verified email's own lockout is honoured too),
and every callback error is one generic message. Two takeover
holes the new account type would otherwise have opened were closed
in the same pass: password login's pre-auth claim branch can no
longer claim a Google account (it has no hash), and password reset
can't bolt a password onto a Google-only account; Google accounts
delete via an email-typed confirmation instead of a password.
Credentials live in `app_settings` (Profile → Google Sign-In
Settings); the secret is never returned by any action. Verified in
the sandbox: unconfigured status + not-set-up error, settings
save/get/remove with the secret absent from every response, a
well-formed Google authorization URL, forged-state refusal, a real
state + bogus code refused by Google's live token endpoint,
consumed-state replay refused, 5 failed callbacks → the standard
lockout message, and register/login/demo/logout regressions.
NOT verified: the positive path — a real Google-verified token
creating/linking an account and issuing its session — because no
Google OAuth client exists yet, so no genuine Google ID token can
be produced. That path shares `seedNewAccount` / `issueSession`
with the verified register flow, but it is NOT exercised, and no
real Google sign-in should be claimed until a free Google Cloud
OAuth client is created, its credentials saved in the app, the
app's page address (e.g. https://vesh.in/ on the standalone site)
registered as the authorized redirect URI, and a real Google
account has signed in end to end.

**Resend email for standalone password reset — added 2026-12-03
(post-audit feature pass, not a ranked issue).** On the hosted app
the reset code is emailed by the user's agent through Gmail; a
standalone server (the Render deploy) has no agent, so the code
was minted and recorded as "no-email-channel" and nothing was
mailed. `requestPasswordReset` now branches on where it runs: the
agent path is first and unchanged when an agent is present; when
there is none, the code is sent via Resend (a plain `fetch` POST
to `https://api.resend.com/emails`, no new dependency) if Email
Settings are configured, and the row keeps recording
"no-email-channel" when they aren't. The outcome is written to the
`password_resets.delivery` field — `resend:<message id>` on
success, `resend-failed` on failure — and never leaks into the
response, which stays the same generic success for real, unknown
and demo emails. Credentials live in `app_settings` (migration
0013's table; no new migration) via Profile → Email Settings
(`getEmailSettings` / `saveEmailSettings` /
`removeEmailSettings`): a sending-only API key + From address,
stored server-side only, the key never returned by any action. A
newly pasted key is verified against Resend before it is stored,
via an intentionally empty POST to the send endpoint — Resend
authenticates before validating, so a live sending key answers
422 while a bogus one answers 401 "API key is invalid" (both
confirmed against the real API). Verified in the sandbox:
unconfigured state reported honestly; a bogus key refused at save
time by Resend's real 401; no-key and unparseable-From saves
refused with nothing stored; identical generic
`requestPasswordReset` responses for a real account, a
nonexistent email and the demo email; 5 wrong codes refused
generically, the 6th reset-locked, reset requests still generic
while locked; register / password login / demo login / logout and
`deleteAccount`'s per-table report all unchanged. NOT verified:
live Resend delivery and the standalone branch of
`requestPasswordReset` itself — this runtime always has an agent,
so the Gmail path is what runs here, and no Resend account or
verified domain exists yet. Resend only delivers to real
recipients from a verified domain, so the end-to-end test
(request code → email arrives → reset → login) waits on vesh.in
being bought and verified with Resend and a real key saved in
Email Settings. Until then, no live delivery is claimed.

## Low priority issues

13. Health dimensions use floor clamps (min 15–22) so a terrible
    wardrobe never scores near 0 — kind, but it compresses the
    scale's honesty at the bottom end.
14. `getIntelligence` evaluation counts packing plans as 0 because
    packing plans live in the client store, not the DB (known,
    documented previously).
15. Seed/catalogue prices are a dated snapshot (13 Nov 2026) —
    labelled in UI and DATA-PLAN.md; retailer pages carry live
    prices.

## Broken features

None found. All 50 actions respond; the §27/§36 flows were
re-verified against the sandbox in previous passes and the three
changed actions were re-verified in this pass (see DATA-PLAN.md).

## Mock features

Clothing scan (starting guess without a key; real Gemini vision
with one), Snap & Style scoring, weather fallback reading — all
labelled in the UI, all behind provider seams.

## Missing features

Real LLM (Ask Vesh is still an intent router), embeddings,
live product APIs (Tier 4, deliberately deferred). Account
deletion and password reset landed 2026-12-02; production auth
landed 2026-11-16; live weather landed 2026-12-02; Google sign-in
landed 2026-12-02 (flow built + refusal paths verified; the first
real sign-in awaits a Google Cloud OAuth client — see issue 12's
addendum).

## Technical debt

Monolith files (6), engine mirrors (7), literal weights (8),
floor-clamped health dimensions (13), one duplicated demo-log
seeding block (`login` and `resetDemoWardrobe` each inline the same
5 demo wear logs — extract when actions.ts is split).

## Security risks

Issue 1 (auth/IDOR) is fixed (2026-11-16), login rate limiting
(issue 10) is fixed (2026-11-21 — see issue 10 for the design and
what was verified), and password reset + true account deletion
are fixed (2026-12-02 — see issue 12). Passwords are
PBKDF2-hashed, session tokens are stored only as SHA-256 hashes,
and logout revokes server-side. Reset codes are stored only as
SHA-256 hashes, expire in 10 minutes, are single-use, and their
verification throttles like login. Two server-side secrets can now exist: the
user's own Gemini API key, and the Google OAuth client secret
behind Google sign-in (added 2026-12-02) — both stored only in
`app_settings`, never returned by any action (settings report only
whether one is configured; the OAuth client ID, public by design,
is the one value shown) and never in the client bundle. Google
sign-in itself is verified with Google server-side and rate-limited
like login — see the Google addendum under issue 12 for its design
and the one path (a real verified-token sign-in) still unverified
for want of a real OAuth client. Otherwise: all inputs Zod-validated with length/range caps,
no user HTML is rendered (React escaping + no `dangerouslySetInnerHTML`
in the client). Uploaded wardrobe photos ARE stored since 2026-11-28
(migration 0010): the client downscales them (1200px, JPEG) and the
server validates the actual bytes — magic-byte sniffing
(JPEG/PNG/WebP/GIF) and a ~2 MB cap, never the claimed type — before
storing them in blob storage under per-user keys; photo URLs are
resolved only inside session-gated actions, blobs are deleted on
replace/remove/item-delete/Delete-My-Data/Delete-Account. Since 2026-11-30 the scan
reads the image's pixels in the browser for the colour/pattern part
of its starting guess (dominant-colour statistics — no image leaves
the device for this, and it is not recognition); the guess stays
labelled and fully editable. Since 2026-12-02, when the user has
saved a Gemini key, the scan photo DOES leave the device — to
Google's Gemini API, from the server action, under the user's own
key — and the prompt is built server-side from a fixed template
plus the image only (no user text enters it), so the injection
surface stays minimal; the response is snapped to the app's
taxonomy field-by-field before it can reach the form. Ask Vesh
is an intent router, not an LLM, so prompt injection
has no model to inject into yet — that changes the day the LLM seam
is wired, and prompts must then be built server-side from validated
fields only.

## Performance risks

Issue 5 (fixed), issue 9, issue 11. Images are 3 owned WebP assets
(147–315 KB) — acceptable. React Query caches all reads; mutations
invalidate centrally.

## AI risks

The standing risk is honesty drift: any future "AI" surface must
ship score + confidence + reasons from the engines (the pattern
outfits and purchases already follow) and must not reintroduce
invented counts — issue 2 was exactly that failure, in miniature.

## Scalability (§18)

- **1,000 users:** works as-is. SQLite + per-user queries + indexes
  (now) handle this comfortably.
- **10,000 users:** login rate limiting (10) landed 2026-11-21;
  broader action throttling becomes mandatory;
  `loadItems` pairing computation (9) needs caching;
  single-file SQLite write contention appears under concurrent
  wear-logging.
- **100,000 users:** move the DB to a hosted Postgres, wardrobe
  photos (stored in blob storage since 2026-11-28) behind a CDN,
  recommendation computation to cached per-user snapshots, and AI
  calls (when real) behind the one-analysis → stored-attributes →
  many-cheap-recommendations pattern already documented in
  AI_ARCHITECTURE.md. None of this needs building now.

## AI cost audit (§19)

Current AI cost is ₹0 to Vesh: weather is Open-Meteo (free,
no key), and the one real model call — Gemini vision, when the
user saves a key — runs on the user's own Gemini free tier, one
call per scanned photo, with the structured result stored as the
item's attributes. All recommendations remain deterministic from
rows. The only repeated-computation waste is
`loadItems` re-deriving pairings per action call (issue 9).

## Recommended fix order

1. ~~Production auth (issue 1)~~ — **done 2026-11-16.**
2. Monolith split (issue 6) — before the next feature wave.
3. Server scoring weights → shared config (issue 8) + engine-drift
   guard (issue 7).
4. ~~Login rate limiting (issue 10)~~ — **done 2026-11-21.**
   ~~Account deletion (issue 12) + password reset~~ — **done
   2026-12-02.** Logging (issue 10 remainder) still open.
5. Bundle splitting (issue 11) with the monolith split.
6. Tier 4 AI: ~~vision~~ **(done 2026-12-02, Gemini key-gated)** →
   LLM → ~~live weather~~ **(done 2026-12-02, Open-Meteo)** →
   live products, each behind its existing seam.

## Validation (§24 journeys, this pass)

- Journey 2/3/5 mechanics unchanged; the three changed server paths
  (pairing counts, empty-wardrobe outfit, clear-AI-memory) were
  exercised directly against the sandbox actions — see DATA-PLAN.md.
- Journey 6 (empty wardrobe): outfit generation now explains itself
  honestly; dashboard/wardrobe empty states already guide to Add.
- Journey 7 (API failure): root error boundary + per-view error
  states with recovery copy (verified in code; intelligence view,
  add-item and auth all surface actionable errors).
- Journey 8 (mobile): unchanged surfaces; the audit build's phone
  capture covers the new Clear AI Memory control.
- Journeys 1/4: unchanged code paths, covered by the audit build.

## Update 2026-11-28 — six new Unique Edge features

Unique Edge grew from five features to eleven ("Eleven things only
your wardrobe knows"): Swap & Lend Circle, Wash & Care Coach, Event
Runway Planner, Style Time Machine, No-Buy Challenge and Rewear
Impact Score. New tables `loans`, `no_buy_challenges`,
`resisted_purchases`, `runway_plans` and the
`wardrobe_items.wears_since_wash` column (migration 0011); migration
0012 initialises `wears_since_wash` for existing rows from their
wear history, since Vesh has no wash history for them.

Verified in the sandbox on a fresh account (see
`docs/DATA-PLAN.md` for the full run): lend → double-lend refused →
return (+15 on-time credits); wash loop (markWashed → logWear →
"Wash now" at the interval); 7-day Placement Week runway with zero
repeated outfits; Time Machine from real wear logs; No-Buy start →
resisted ₹5,995 logged → Smart Shop locked → end recorded; Rewear
Impact score 62 / 330 rewears / 17 replacements avoided; demo login
regression passed.

Honest limits, unchanged from the pattern above: runway weather then used
the labelled demo-weather seam; live Open-Meteo weather replaced
it on 2026-12-02; impact and wash
savings are labelled estimates over exact wear counts, with the
method disclosed in the UI; Time Machine starts with one month of
demo history and grows with logged wears. Scores above are not
re-claimed by this wave — no new audit pass was run.

## Update 2026-12-02 — standalone branch synced with main

The `standalone` (Render deploy) branch was three commits behind
`main` and was synced by a real three-way merge (base `6fdae92`):
the 2026-11-30 cloth upload upgrade (bulk queue, pixel-read colour,
crop/rotate), the 2026-12-02 add-all upgrade (live Open-Meteo
weather, Gemini vision wiring, password reset + true account
deletion, migration 0013) and the 2026-12-02 Google sign-in
(migration 0014, `profiles.google_sub` + `google_oauth_states`).
Standalone divergences were kept: its own Bun server + runtime (no
`@hatch/space-sdk` anywhere), Vesh branding (internal identifiers
such as `WearWiseProvider`, `useWearWise`, `askWearWise` and the
`ww-` session keys were kept, as in the rename), robots.txt +
sitemap.xml + canonical `https://vesh.in/`, and `render.yaml`
(`runtime: node`, service `vesh`, disk `vesh-data`).

One adaptation was required. `requestPasswordReset` on `main`
sends the code through the user's agent (`ctx.agent.spawnTask` →
Gmail). A standalone server has no agent, so `Ctx.agent` is
optional (`server/src/runtime.ts`) and the action degrades
honestly: the code is still minted, hashed, rate-limited and
single-use exactly as on `main`, but nothing can mail it — the row
is recorded with delivery `"no-email-channel"` (verified: a reset
requested on the synced server stored exactly that value). Password
reset by email is therefore **unavailable on a Render deploy until
an email sender is wired**; the rest of the flow (minting, lockout,
redemption, session ending) works. This is the one feature that is
weaker on `standalone` than on `main`.

Verified over HTTP against the merged standalone server (fresh
`vesh.db`, migrations 0001–0014 applied): typecheck + build pass;
`healthz` reports 80 actions; landing 200 with title Vesh, robots +
sitemap served; demo login seeds 24 items; no-token requests
rejected; `getWeatherOutfit` returned source `"live"`, 21°C
Overcast, Pune (not the 24°C demo); tomorrow 30°C Mostly clear,
source live; a 3-day College Fest runway returned all days source
live; `generateOutfit` College returned confidence 71 with 4
items; `getGoogleAuthStatus` unconfigured and `startGoogleAuth`
refused with the honest setup message; Google settings save →
configured with the client ID shown and the secret never returned
→ a well-formed Google auth URL (`redirect_uri https://vesh.in/`)
→ remove → unconfigured; `getVisionSettings` unconfigured,
provider "Google Gemini vision"; a bogus Gemini key was refused by
Google's real 400 path; `analyzeClothing` with a real JPEG and no
key returned the honest starting guess; `addItem` with a real JPEG
saved with a `photoUrl` that serves 200, and text bytes labelled
image/jpeg were refused; register → reset request returned the
generic success → wrong code refused generically → `deleteAccount`
with a wrong password refused, with the correct password returned
the exact per-table report (24 wardrobe items, 5 wear logs, 1
session ended), the dead token then returned a null session, and
demo deletion was refused.

Honest limits (unchanged from `main`'s): the live Google
round-trip and the verified-token create/link path are not
exercised — no Google OAuth client exists yet; live Gemini
detection is not exercised — no key exists yet; the reset happy
path (correct emailed code → new password → login) cannot be
observed on `standalone` at all, because there is no email
channel here; the bulk queue walk, pixel colour against a
misleading filename, and crop/rotate were not driven in a live
browser (browser-side only). `space.json` and `bunfig.toml` are
still present on the `standalone` branch (inherited from `main`;
snapshot pushes cannot delete) and need a separate delete for a
clean standalone tree.
## Hacker + lawyer audit (2026-12-03) — top 3 findings FIXED

A separate adversarial audit (hacker + Indian-lawyer pass over the
live app and the GitHub code) returned 2 Critical, 9 High, 8 Medium,
7 Low. The top 3 were fixed the same day (migration 0015); the rest
remain open and are NOT addressed by this change.

- **C1 (Critical) — global secrets overwritable by any account:
  FIXED.** The Gemini / Google OAuth / Resend secrets in
  `app_settings` are now owned by one account (the first non-demo
  password account; adopted from existing data, claimed by the
  first registration on a fresh install; demo can never own). All
  six save/remove settings actions require owner + password
  re-confirmation (`requireOwner`); non-owners get configured-state
  only from the GETs and no forms in Profile. The Google redirect
  URI is allowlisted to the app's own addresses (vesh.in /
  localhost). `unlinkGoogle` added (google_sub was set-only).
  Config changes are recorded in `config_audit_log`, owner-readable.
  Sandbox-verified end-to-end (demo + ordinary account refused;
  owner wrong-password refused; owner + bogus Gemini key refused by
  Google's real check; foreign redirect URI refused; audit log
  written; unlink works) — details in DATA-PLAN.md.
- **C2 (Critical) — no Privacy Policy / Terms / consent: FIXED.**
  Real in-app Privacy Policy (DPDP Act 2023: data + purposes,
  rights incl. the existing export/delete flows, retention, 18+,
  processors and what each receives, transfers outside India,
  grievance officer, Indian law) and Terms pages replaced the
  footer toasts and are linked from the footer and signup. Signup
  requires the consent checkbox + 18+ confirmation, enforced
  server-side and recorded (`profiles.consent_at`). The grievance
  contact is owner-configurable (`grievance_email`); until set it
  is a clearly-flagged placeholder — the owner must replace it
  with a real monitored inbox before public launch. Stale landing
  copy corrected (real Gemini scan when keyed; live Open-Meteo
  weather; prices carry their November 2026 check date) in the
  separate `wearwise-landing-page` artifact's source, which needs
  its own republish.
- **H4/H1 (High) — unverified, enumerating, unthrottled register:
  FIXED.** Registration now emails a 6-digit verification code
  (reset machinery: hashed, 10-minute, single-use, same delivery
  channel); the account cannot sign in until verified, and login
  refuses unverified accounts with the generic credential failure.
  Duplicate emails return the identical generic success and leave
  verified accounts untouched. Register is throttled per email
  (5/15 min) and via a server-wide bucket (the runtime exposes no
  client IP — the per-IP dimension is that bucket, documented in
  ARCHITECTURE.md); verification-code entries throttle the same
  way. Sandbox-verified incl. lockouts and the full
  register → blocked login → verify → session path.
- **Still open from that audit** (unchanged by this fix): reset
  request throttling beyond the existing per-code rules, the shared
  Google-callback lockout bucket, Snap & Style's photo handling,
  per-account AI quotas / scan caps, password-change action and
  session rotation, and the remaining Medium/Low items.

## Hacker + lawyer audit (2026-12-03) — next tier: H2, H3, H9 FIXED

The first half of the audit's next tier — the auth and abuse items —
was fixed the same day (migration 0016 for the `delete_codes`
table; the throttles reuse `app_settings` counters and the
`login_attempts` / `register_attempts` tables).

- **H2 (High) — password-reset requests unthrottled: FIXED.**
  `requestPasswordReset` now mints at most 5 codes per email per
  rolling hour, and never re-mints or re-emails while a code for
  that email is still live; past either rule the response stays the
  same generic success with nothing minted, emailed or spawned.
  Sandbox-verified: first request minted (counter 1); two further
  requests left the stored code hash and counter untouched; after
  forcing expiry, mints 2–5 landed; the 6th request inside the hour
  minted nothing (hash + counter unchanged) with the generic
  response. Redeem side unchanged and re-verified (wrong code
  generic, correct code redeems, code single-use, login with the
  new password works).
- **H3 (High) — one global Google-callback lockout bucket: FIXED.**
  Callback failures now count per presented state
  (`gcb:<state hash prefix>` in `login_attempts`); `startGoogleAuth`
  is throttled to 30 starts per rolling hour server-wide (the
  runtime exposes no client IP — same documented workaround as
  registration). Sandbox-verified with a planted sandbox OAuth
  config: five forged callbacks with one state locked only that
  state's bucket (6th attempt got the lockout message), while a
  callback carrying a fresh real state still reached Google's
  token exchange and failed generically on the bogus code — not
  locked out; no `google-callback` bucket exists; states remain
  single-use; starts 29–30 succeeded and the 31st was refused.
  NOT verified: a full real Google sign-in round-trip (no real
  OAuth client exists yet — unchanged from before).
- **H9 (High) — no password change, sessions never revoked,
  Google delete confirmed by typing the account email: FIXED.**
  New `changePassword` (current password required, wrong entries
  count toward the login lockout; revokes all OTHER sessions, the
  caller's survives) and `signOutEverywhere` (revokes ALL sessions
  including the caller's), plus a Profile "Account security"
  section. Google-only accounts now delete only with the fresh
  6-digit code from the new `requestDeleteAccountCode` (own
  `delete_codes` table; wrong codes throttle per email). Sandbox-
  verified: wrong current password refused; correct change →
  `otherSessionsEnded: 1`, other session dead, current session
  alive, old password login refused, new password login works;
  sign-out-everywhere ended both live sessions; Google fixture
  account — code emailed (delivery recorded), typing the email
  refused, wrong code refused, planted known code deleted the
  account with the exact per-table report; password-account
  `requestDeleteAccountCode` refused (password confirmation
  instead); password `deleteAccount` wrong-password refusal and
  full report regression pass.
- **Regressions re-verified in the same pass**: owner gating
  (demo `isOwner:false`, `saveVisionKey` refused owner-only),
  grievance contact (placeholder flagged), email verification
  (unverified login + wrong code both generic), demo login,
  password login, live weather (Open-Meteo "live", Pune + 8-day
  forecast), Google unconfigured state, generic reset responses
  for unknown and demo emails.
- **Also in this build, outside this pass's verification scope**:
  the rest of the next tier landed in the same codebase — Snap &
  Style now sends the uploaded photo itself to Gemini when a key
  is configured (H5), the vision budget (20 calls/account/day +
  cooldown) gates both scan actions (H7), and per-account quotas,
  retention trims and the lazy janitor are in place (H8). Those
  were not re-verified in this pass; this pass verified H2, H3,
  H9 and the regressions listed above. Third-party disclosure
  wording beyond the Privacy Policy (H6) and the remaining
  Medium/Low items stay open.

## Hacker + lawyer audit (2026-12-03) — next tier: H5, H7, H8, M7 FIXED

The second half of the audit's next tier — the scan cap, quotas,
Snap & Style honesty and the disclaimer items — was verified in
the sandbox in its own pass (the code had landed with the first
half; this pass verified it end-to-end and finished the docs).
No migration: the vision counters and windows reuse
`app_settings`.

- **H7 (High) — the AI scan was unthrottled: FIXED.** Gemini
  vision calls are capped per account: 20 per UTC day, shared by
  `analyzeClothing` and `analyzeOutfitPhoto`, with a 15-second
  cooldown between calls; the shared demo account is capped like
  any other. At the cap or inside the cooldown no Gemini call is
  made — the caller gets the starting guess / sample score with
  the reason in `providerNote` ("Daily AI scan limit reached —
  each account gets 20 photo reads a day…"). Sandbox-verified on
  the demo account with a planted (bogus) Gemini key, so the gate
  itself was what ran: a first keyed scan attempt counted 1
  against the day budget and set the last-call timestamp; a call
  inside the cooldown returned the cooldown note and counted
  nothing; with the day counter at 20, both scan actions returned
  the daily-limit message and the counter stayed at 20 (no call
  made, no budget consumed).
- **H8 (High) — no per-account quotas, expired rows never swept:
  FIXED.** Hard caps with clear messages — 500 wardrobe items,
  200 saved outfits, 50 runway plans — plus retention trims
  (newest 200 buy analyses / 1,000 feedback / 2,000 wear logs per
  account). Sandbox-verified with fixture rows planted in the
  sandbox DB copy: at 500 items `addItem` refused with the limit
  message; at 200 outfits `saveOutfit` refused; at 50 plans
  `generateRunwayPlan` refused; `analyzePurchase` trimmed
  analyses 206 → 200 and `recordFeedback` trimmed feedback
  1,006 → 1,000. The janitor (`runJanitor`, lazily from
  register / login / demoLogin / getSession, at most once per
  10 minutes per process, no cron) deletes expired sessions,
  OAuth states and code rows, stale throttle rows and stale
  counters. Janitor verification: every delete predicate was
  exercised against the planted fixtures in a rolled-back SQL
  simulation of `runJanitor` — expired session / OAuth state /
  all three code rows deleted, the live session kept; stale
  login + reset throttle rows deleted, the fresh row kept; the
  2020 vision-day counter deleted, today's kept — and the
  wiring (lazy calls at the top of register / login / demoLogin
  / getSession, 10-minute per-process throttle, failures
  swallowed) is confirmed in code. NOT observed end-to-end: the
  sandbox action server's clock advances far slower than real
  time, so the 10-minute window between the janitor's first run
  (session start) and its next eligible run could not be crossed
  inside the verification session; the sweep itself is expected
  to behave exactly as the simulation shows.
- **H5 (High) — Snap & Style scored a photo it never received:
  FIXED.** The client now sends the uploaded photo (browser-
  downscaled, same validated shape as the clothing scan) with
  the score request. With a Gemini key configured,
  `geminiOutfitScore` reads the photo and the breakdown/analysis
  describe the photographed outfit (`source: "vision"`); in
  every other case the result is the sample/style score
  (`source: "sample"`) and `providerNote` says the photo wasn't
  read. The UI badges each result with its source. Sandbox-
  verified for the unkeyed and capped paths (photo supplied →
  `source: "sample"` with the honest note; at the vision cap →
  sample score with the daily-limit note). A live vision-derived
  score is NOT verified: no real Gemini key exists yet — with a
  bogus key the provider call fails and the action falls back to
  the labelled sample score, which is the verified behaviour;
  the success path is the same wiring the clothing scan uses.
- **M7 (Medium) — trademark / affiliate disclaimer + honest
  prices: FIXED.** The Terms of Service carry a "Brands, prices
  and retailer links" section: brand/product names are
  trademarks of their owners, no affiliation or endorsement,
  purchases are with the retailer, and catalogue links are plain
  links — no affiliate code, no commission. Catalogue price
  surfaces (landing brands section, Buy-or-Skip and Smart Shop
  intros, and the Terms themselves) state prices were checked
  in November 2026. The separate landing-page artifact's FAQ
  (visible + JSON-LD) and llms.txt corrections were confirmed in
  its source in this pass; that page still needs its own
  republish to go live.
- **Regressions re-verified in the same pass**: owner gating
  (demo `saveVisionKey` refused owner-only), email verification
  (register → unverified login generic → code recovered from the
  sandbox hash → `verifyEmail` issued a session → login works),
  H2 (second reset request left the live code hash and the
  request counter untouched; wrong code generic, correct code
  redeemed, login with the reset password works), H9
  (`changePassword` wrong-current refused, correct change →
  old password refused, new password works; `signOutEverywhere`
  ended 2 sessions and the token died), demo login, password
  login, live weather (Open-Meteo "live", Pune 30°C + 8-day
  forecast), Google unconfigured state (`configured:false`,
  `startGoogleAuth` not-set-up message), `deleteAccount`
  wrong-password refusal and the exact per-table report
  (24 wardrobe items, 5 wear logs, 1 session ended).

## Hacker + lawyer audit (2026-12-03) — medium tier, first half: M1, M2, M3 FIXED

The first three Medium findings were fixed the same day
(migration 0017 for the `unlock_codes` table; M2's cryptography
lives in a new privileged host module, `server/src/privileged.ts`).
Verification ran against the real built server bundle in a local
worker harness (the runtime's own worker + privileged CLI) on
scratch copies of the sandbox DB — 100+ checks across four
scenario runs — plus a daemon-sandbox smoke test of the new
actions.

- **M1 (Medium) — the login lockout could be weaponised against
  a victim, with no way out: FIXED.** New `requestUnlockCode` /
  `redeemUnlockCode`: when an email is locked out of sign-in or
  reset, a 6-digit unlock code is emailed to the account's own
  address (own `unlock_codes` table, same hashed / 10-minute /
  single-use machinery and delivery channel as the other codes);
  redeeming it clears BOTH lockout counters for the email. It
  never signs anyone in and never changes the password. Verified:
  5 failed logins locked the account (correct password refused);
  the unlock code was minted; a wrong code failed generically
  and the lock held; the correct code cleared `login_attempts`
  and login worked again. Same for the reset lockout (correct
  reset code refused while locked → unlock → the same reset code
  redeemed → login with the new password worked). Nonexistent
  and not-locked emails get the identical generic `{ok:true}`
  with nothing minted; redeeming for an unknown email fails with
  the same generic message. Minting is throttled like reset
  requests (5/hour, live code never re-minted). No CAPTCHA was
  added (none is available). NOT observed: the unlock email
  landing in a real inbox (delivery is recorded server-side —
  "task-failed" in the harness, where no agent/Gmail exists —
  same limit as the other code emails).
- **M2 (Medium) — provider secrets stored as plaintext in
  `app_settings`: FIXED.** The Gemini key, Google client secret
  and Resend key are now AES-256-GCM ciphertext
  (`enc:v1:…`) under a key derived from the `VESH_SETTINGS_KEY`
  environment variable. The crypto runs in the privileged host
  module (actions are sandbox-forbidden from reading the
  environment); the env key never enters the action worker, the
  database or any response, and all secret reads/writes route
  through `getSecretSetting` / `setSecretSetting`. Verified in
  three phases: (A) no env key — a saved Google secret was
  stored plaintext, the settings GETs reported
  `secretsEncrypted:false`, Google sign-in read it as
  configured, the demo account was refused the owner-only save
  and the owner with a wrong password was refused; (B) env key
  set — the phase-A plaintext secret was re-stored as
  `enc:v1:` ciphertext on first read (migration-on-read) and
  still read as configured, a newly saved secret was stored
  encrypted and decrypted end-to-end (Google configured), no
  secret value appeared in any GET response, and bogus Resend /
  Gemini keys were still refused by their live provider probes
  with nothing stored; (C) a different env key — the stored
  secret read as not-configured and Google sign-in honestly
  reported unconfigured, with no crash. With no env key the
  behaviour stays plaintext BY DESIGN and Profile shows the
  owner the "secrets are stored unencrypted — set
  VESH_SETTINGS_KEY" warning in all three provider-settings
  sections. NOT verified: the encrypted path inside the hosted
  daemon sandbox itself (its privileged host process has no
  `VESH_SETTINGS_KEY` in its environment — the encrypted path
  was verified with the key supplied to the same privileged
  bundle through the runtime's own CLI, which is the exact code
  the daemon runs per call).
- **M3 (Medium) — delete not transactional, export incomplete,
  `deleteMyData` left auth rows behind: FIXED.**
  `deleteAccount`'s database deletes now run as one atomic
  `db.batch` (photo blobs first — they have no transactions, so
  a blob failure leaves the account intact). Verified: wrong
  password refused with the account intact; correct password
  returned the exact per-table report (24 wardrobe items, 5
  wear logs, 1 session ended, 0 photos) and the profile,
  wardrobe, wear logs and sessions were all gone, with login
  afterwards failing generically. `exportMyData` now contains
  `wearLogs` (the 5 seeded rows), `itemChallenges`,
  `tomorrowPlans` and `profile.styleNotes` — all asserted
  present. `deleteMyData` now also clears the email-keyed rows:
  verified with planted `login_attempts`, `password_resets` and
  `resetreq:` counter rows — all gone after the delete, the
  wardrobe emptied (24 items reported), the profile kept and
  the account still able to log in. The demo account refusal
  is unchanged (covered by the pre-existing guard + the C1-era
  tests; demo `deleteAccount` was not re-run in this pass).
- **Regressions re-verified in the same pass**: register →
  unverified-login-generic → verify → session; H2 (live reset
  code never re-minted, request counter stays 1); H3 (five
  forged callbacks locked only their own state bucket, a fresh
  state's callback still failed generically rather than locked,
  no shared `google-callback` bucket, flow starts capped at
  30/hour with the 31st refused); H7 (first keyed scan counted
  1 against the day budget; at 20 the daily-limit note returned
  with no call made; the cooldown branch verified with a
  planted `visionlast` — note returned, no call, no budget
  consumed. Note: in this environment a bogus-key Gemini call
  takes ~25 s, longer than the 15 s cooldown, so back-to-back
  real calls legitimately outlast the cooldown — the branch
  itself is what was asserted); H8 (addItem refused at the
  500-piece cap with fixture rows); H9 (changePassword happy
  path — other session revoked, old password refused, new
  works; signOutEverywhere ended all sessions; Google-only
  account: typing its email did NOT delete it, the emailed
  deletion code did); owner gating (above); grievance
  placeholder honestly flagged; demo login; password login;
  live weather answered (live or labelled demo); Google
  unconfigured state. Privacy/Terms pages are unchanged client
  pages (covered by the audit build's render).

## Hacker + lawyer audit (2026-12-03) — medium tier, second half: M4, M5, M6, M8 FIXED

The remaining four Medium findings were fixed the same day. No
migration was needed: M4 keys off the `last_worn_at` every wear
path already maintains, M5/M6/M8 are validation, one new action
and copy. Verification ran against the daemon sandbox (a copy of
the real data) through the published actions, on the demo
account.

- **M4 (Medium) — wear counts and the No-Buy "₹ saved" total
  were farmable: FIXED.** `wearOutfit` and `logWear` now apply
  same-day dedup per item (`wornAlreadyToday`, keyed on the UTC
  date of `last_worn_at` — the same day definition
  `logChallengeWear` already used): a piece already counted
  today keeps its `wornCount` / `wearsSinceWash` exactly, and
  the response says so (`wearOutfit` returns `counted`,
  `alreadyWornToday` and an honest message; `logWear` still
  records the wear-log row — the social context is real — but
  its message states the counts didn't move). Because every
  wear path maintains `last_worn_at`, the cap is one count per
  piece per day across flows: a challenge wear also satisfies
  the day for `wearOutfit`. `logChallengeWear` itself is
  unchanged (its own same-day refusal was already correct).
  `logResistedPurchase` now counts the same label
  (case-insensitive) at most once per day per challenge; a
  repeat returns the current totals with an "already logged
  today" message and inserts nothing. Verified in the sandbox:
  three wear calls against one piece moved it 24 → 25 exactly
  (a mixed outfit counted only the fresh piece, 18 → 19);
  `logWear` on the already-worn piece returned the dedup
  message; a piece whose `last_worn_at` was a previous day
  counted again (the day-boundary case — a literal next-day
  re-test would need a clock change); the resisted cap held
  (₹4,999 logged once, a differently-cased repeat refused with
  the total unchanged, a different label counted, and
  `exportMyData` showed exactly the 2 genuine rows); the
  challenge flow's own dedup re-verified (day 1 logged, second
  tap refused with its original message).
- **M5 (Medium) — product links were unvalidated and rendered
  verbatim into `href`: FIXED.** `addItem` and `updateItem`
  share one schema field (`productUrlArg`): a trimmed string
  that must parse as an `http:`/`https:` URL (empty/null =
  no link); anything else is refused with "Product link must
  be a web address starting with http:// or https://…".
  `updateItem` also gained `brand` / `retailer` fields, and
  the wardrobe edit dialog now exposes brand, retailer and
  the product link. Client-side, `ItemCard` renders the link
  only through `safeHttpUrl()` — a stored value that doesn't
  parse as http(s) renders as no link. Verified in the
  sandbox: `javascript:alert(1)`, a `data:text/html` URL and
  `//evil.example/phish` were all refused at `addItem`, and
  `javascript:` again at `updateItem`, each with the clear
  message; a valid https link saved, an http link updated and
  persisted (read back on the row), and null cleared it. NOT
  driven end-to-end: a pre-existing legacy row with a non-URL
  `productUrl` rendering in the wardrobe — no such row exists
  in the data to drive it with (all stored links are http(s));
  that path rests on the `safeHttpUrl` guard, which is the
  same parse the server enforces, plus the edit dialog opening
  a legacy value as an empty (clear-on-save) field.
- **M6 (Medium) — no profile correction, no retention policy,
  no breach process: FIXED.** (a) New `updateProfile` action +
  Profile → "Your Profile — Name & Style Notes": the signed-in
  user can correct their name and style notes (email stays the
  read-only sign-in identity; the password keeps its H9 flow).
  Verified: update persisted and read back via `getProfile`,
  an empty name was refused, and another account's id with the
  caller's session was refused ("This session doesn't match
  the requested account"). (b) Retention is now a documented,
  enforced policy: the H8 janitor already purged expired
  sessions / OAuth states / code rows and stale throttle rows;
  it now also sweeps stale `visionlast:` cooldown stamps
  (2 days) and trims the config-audit log to its newest 500
  entries, and the Privacy Policy's "How long we keep data"
  section states every period (codes 10 minutes; sessions 30
  days; attempt rows deleted once window + lock pass; scan
  counters a day; in-account history caps 2,000 wear logs /
  1,000 feedback / 200 purchase checks). The janitor's two new
  deletes were NOT observed end-to-end — no action surface
  exposes the code/counter tables, and the janitor runs lazily
  (the same limit the H8 pass recorded); they are additive
  deletes in the same `runJanitor` that the earlier tiers
  verified. (c) The Privacy Policy gains "If something goes
  wrong — security incidents": the Grievance Officer email is
  the incident contact, and the procedure (contain → assess →
  notify the Data Protection Board of India and every affected
  user by email without undue delay, in plain language →
  record and fix the root cause) is written out.
- **M8 (Medium) — other people's data collected with no
  notice: FIXED.** The lend form and the Repeat Radar audience
  entry now carry a short notice (first name / nickname /
  group label only, only what the person is comfortable with,
  stays in your account, never contacted), and the Privacy
  Policy gains a "Data about other people" section covering
  borrower names, audiences and locations, the user's
  responsibility for a fair basis, our processing limits, and
  removal via the app or the Grievance Officer. The notices
  are client copy (covered by the audit build's render); the
  policy section ships in the same client bundle.
- **Regressions re-verified in the same pass**: demo login;
  live weather (Open-Meteo "live", Pune 26 °C + 8-day
  forecast); Google unconfigured state (`configured:false`);
  owner gating (`getVisionSettings` for the demo account:
  `isOwner:false`, no secret material); M1 endpoint generic
  (`requestUnlockCode` returned the same `{ok:true}` for a
  non-locked email); M3 export completeness (profile with
  styleNotes, wearLogs, itemChallenges, tomorrowPlans,
  resistedPurchases all present); grievance contact endpoint
  (placeholder honestly flagged). NOT re-run in this pass:
  password login and the full M1/M2/H7/H9 suites — those code
  paths are untouched by this edit (verified in their own
  passes above); the one shared surface, `runJanitor`, only
  gained deletes.
