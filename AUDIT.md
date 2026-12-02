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
   saved a key) · Gmail via the user's agent (password-reset codes)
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
| Snap & Style | MOCK AI — scores anchored on owned items (labelled) |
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
is yet), Snap & Style (mock), Onboarding (checklist in Intelligence
hub, not a first-run wizard).
MOCK (labelled): Snap & Style, scan-without-a-key, weather fallback.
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
