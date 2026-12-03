# WearWise

**Know what you own. Know what to wear. Know what to buy.**

An AI-powered personal wardrobe and shopping intelligence platform.
One wardrobe powers everything: the AI Stylist, outfit generator, Style DNA,
Snap & Style, Buy-or-Skip with duplicate detection and What-If simulation,
wardrobe gap analysis, Smart Shopping, Weather Stylist, Pack Smart and
Ask WearWise all read and write the same underlying data.

## Run it

This is a Muse web artifact (TypeScript space):

- `client/` — React client (`client/src/App.tsx` is the shell; shared models
  in `client/src/models/`, the central store in `client/src/store/`,
  services in `client/src/services/`)
- `server/src/actions.ts` — typed server actions; all intelligence lives here
  and computes from the user's real wardrobe rows
- `server/src/schema.ts` — database schema (profiles, wardrobe_items,
  saved_outfits, buy_analyses, feedback)
- `drizzle/` — SQL migrations

No environment variables or API keys are required (see `.env.example`).

## Architecture

See **ARCHITECTURE.md** (system + Intelligence Layer) and
**AI_ARCHITECTURE.md** (per-feature AI status, provider abstraction,
future integration points).

```text
User
  ↓
WearWise State (React Context + useReducer — WearWiseProvider)
  ↓
Wardrobe (server rows = single source of truth)
  ↓
Intelligence Layer — Context · Style · Preference · Recommendation
                     Scoring · Confidence · Explanation · Personalization
  ↓
Services (wardrobeService / aiService / shoppingService / weatherService / storageService)
  ↓
Outfits · Insights · Recommendations (score + confidence + reasons)
  ↓
User Feedback (rating + reason, feedback table)
  ↓
Updated Preferences → better recommendations
```

The **Intelligence** view is the hub for the layer: Wardrobe Health
(9 explained dimensions), AI Confidence, AI Memory, preference
weights, Wardrobe ROI, insight feed, Style Evolution, AI Evaluation,
smart notifications, 5-minute onboarding progress, Demo Reset, and
Export / Delete My Data.

Outfits reference clothing **item IDs only** — never embedded clothing
objects — so editing or deleting a piece is reflected everywhere, and a
deleted piece drops out of saved outfits gracefully at read time.
Analytics (health score, cost-per-wear, colour distribution, gaps) are
derived from the wardrobe rows, never stored as frozen counters.

## AI feature status

| Feature | Status |
| --- | --- |
| Clothing scan (Add Clothing) | Real Gemini vision read when a key is saved in Profile → AI Scan Settings; otherwise the honest editable "starting guess" (pixel colour + filename), no fake confidence |
| Style DNA | Deterministic derivation from wardrobe + feedback |
| Outfit engine (5-factor scoring) | Deterministic, feedback-aware |
| Snap & Style | Mock AI scoring anchored on owned items |
| Buy / Skip, Duplicate Detector, What If | Deterministic over wardrobe rows |
| Gap analysis, insights, analytics | Deterministic derivation |
| Weather Stylist | Live Open-Meteo weather for Pune (current + 8-day forecast); the old demo reading remains only as a labelled fallback |
| Pack Smart | Deterministic capsule from owned pieces |
| Ask WearWise | Intent routing over the real services (incl. ROI / health / evolution) |
| Smart Shop | Real branded catalogue (Meta Catalog, India/INR) |
| Intelligence Layer | Unified engines — every outfit/purchase ships score + confidence + reasons; advanced feedback (rating + reason) updates preference weights that bias future picks |
| Wardrobe ROI / Health / Evaluation | Deterministic derivations, shown in the Intelligence hub |

## Future integration points (Tier 4)

- **Computer vision / CLIP / YOLO** → Gemini vision landed behind
  `analyzeClothing` (2026-12-02, key-gated); Snap & Style scoring is
  still the mock seam
- **LLM** → Ask WearWise's intent router is the seam
- **Weather API** → landed 2026-12-02: Open-Meteo live weather behind
  `weatherService` / `getWeatherOutfit`
- **Product APIs / affiliate feeds** → the `Product` model is source-agnostic
- **Firebase** → `storageService` is the only localStorage gateway;
  durable data already lives server-side
- **Virtual try-on / wardrobe video scanning** → new actions behind the
  existing service layer

## Known limitations

- The clothing scan is real vision only when a Gemini API key is saved;
  until then it stays a starting guess the user reviews and corrects
  before saving. No key exists yet, so the live vision call itself is
  unverified (the fallback and the key-verification wiring are).
- Weather is live Open-Meteo for Pune; when the live call can't be
  made, surfaces show the old demo reading labelled as demo.
- Seeded/demo pieces show fit "Regular" and formality-derived occasions
  until the user edits them; no per-product fit data is invented.
- **Sign-in is production auth** (since 2026-11-16): email + password
  accounts (PBKDF2-hashed server-side) with server sessions — every
  user-scoped action requires a live session matching the account, so
  rows can't be reached by guessing an id. The one-tap demo account
  stays passwordless and shared. Login rate limiting landed
  2026-11-21; password reset (emailed code via Gmail) and true
  account deletion landed 2026-12-02 — see **AUDIT.md** for the full
  senior technical audit (health scores, AI capability matrix,
  ranked issues, fix order).
- **Google sign-in** (2026-12-02): "Continue with Google" runs the
  standard OAuth 2.0 flow server-side — Google verifies the identity,
  the server verifies Google's ID token (audience, issuer, expiry,
  verified email, nonce) before issuing the same 30-day session; a
  new Google email gets a seeded account, an existing password
  account with the same verified email is linked and keeps password
  login, and the demo account can never be claimed via Google. It is
  **not live yet**: no Google Cloud OAuth client exists. To turn it
  on, create a free OAuth client (Web application) in Google Cloud
  Console, register the app's own page address as the Authorized
  redirect URI (for the standalone site that's its home address,
  e.g. `https://vesh.in/`), and save the client ID + secret in the
  app under Profile → Google Sign-In Settings. Until then the login
  screen honestly shows "Google sign-in isn't set up yet" — the flow
  and every refusal path are built and sandbox-verified, but no real
  Google sign-in has been exercised.
- **Password-reset email on standalone deploys** (2026-12-03): on
  this hosted app, reset codes are emailed by the user's agent
  through Gmail. A standalone server (the Render deploy) has no
  agent, so there the code is sent through [Resend](https://resend.com)
  (free tier) when a sending-only API key + From address are saved
  under Profile → Email Settings — the key is verified against
  Resend at save time, stored server-side only and never returned.
  With no key configured, the reset row honestly records
  `no-email-channel` and nothing is mailed; the requester always
  sees the same generic response either way. It is **not live
  yet**: no Resend account or verified domain exists, and Resend
  only delivers to real recipients from a verified domain — the
  end-to-end test waits on `vesh.in` being bought and verified
  with Resend.

---

## Push this code to GitHub

This zip is the complete, current WearWise source (including saved
uploaded clothes photos, the six new Unique Edge features —
Swap & Lend Circle, Wash & Care Coach, Event Runway Planner, Style
Time Machine, No-Buy Challenge and Rewear Impact Score — the
2026-11-30 upload upgrade, the 2026-12-02 live weather, real AI
scan and finished auth, and the 2026-12-02 Google sign-in, and the 2026-12-03
Resend email sender for standalone password reset), in one
`wearwise/` folder. To put it on GitHub:

1. Unzip it, then go to <https://github.com/new> and create an empty
   repository named `WearWise` — do **not** tick "Add a README file"
   (this folder already has one).
2. Open a terminal inside the unzipped `wearwise/` folder and run:

   ```bash
   git init
   git add .
   git commit -m "WearWise — six new Unique Edge features"
   git branch -M main
   git remote add origin https://github.com/<your-username>/WearWise.git
   git push -u origin main
   ```

3. When GitHub asks for a password, use a **personal access token**,
   not your account password: GitHub → Settings → Developer settings →
   Personal access tokens → generate one with `repo` scope, and paste
   that token as the password.

Already have the `WearWise` repo (Satya123221/WearWise)? Replace its
contents with this folder, then `git add .`, commit and `git push` —
or unzip over a fresh clone for a clean match.

## Running the code

WearWise is built as a Muse TypeScript web artifact (Bun + React +
server actions + Drizzle/SQLite):

```bash
bun install
bun run typecheck   # client + server, strict TypeScript
bun run build       # builds server actions and the client bundle
```

- `client/` — React client. `client/src/App.tsx` is the shell; shared
  models live in `client/src/models/`, the central store (React Context
  + useReducer) in `client/src/store/`, services in
  `client/src/services/`, and the Intelligence Layer engines in
  `client/src/intelligence/`.
- `server/src/actions.ts` — typed, Zod-validated server actions; all
  intelligence computes here from the user's real wardrobe rows.
  Production auth lives here too: PBKDF2-HMAC-SHA256 password hashing,
  server sessions (30-day expiry, only a SHA-256 hash of the token is
  stored), session gating (`requireAuth`) on every user-scoped action,
  and login rate limiting (AUDIT issue 10, fixed 2026-11-21): failed
  sign-ins are counted per lowercased email in the `login_attempts`
  table — 5 failures within 15 minutes locks that email for 15
  minutes, the lock is checked before password verification, a
  successful sign-in clears the counter, and unknown-email and
  wrong-password failures return the identical message so a response
  never reveals whether an account exists. Uploaded wardrobe photos
  are stored here too (since 2026-11-28): the client downscales each
  photo to at most 1200px, the server verifies it is a real image and
  stores it in blob storage under a per-account key recorded on the
  wardrobe row (`photo_blob_key`); photos can be replaced or removed
  when editing an item, are deleted with the item, and are covered by
  Export / Delete My Data. The upload scan is real Gemini vision when the user has saved a
  key in Profile → AI Scan Settings; without a key it is still the
  starting guess the user corrects.
  The six new Unique Edge features (since 2026-11-28) live here too:
  Swap & Lend Circle, Wash & Care Coach, Event Runway Planner, Style
  Time Machine, No-Buy Challenge (which really locks Smart Shop
  while it runs) and Rewear Impact Score — all computed from the
  user's real wardrobe rows. Honest limits: runway weather is now live Open-Meteo (each day
  records its source; plans saved before 2026-12-02 read back as
  demo, which is what they were), impact and wash savings are
  labelled estimates over exact wear counts, and Time Machine starts
  with one month of demo history and grows with logged wears. Upload upgrade (2026-11-30): Add Clothing now takes many photos at once into a review queue (multi-pick, drag-drop, camera) with a per-photo editable form, quick-add, skip and an advisory duplicate warning; the starting guess's colour is measured from the photo's actual pixels in the browser (dominant-colour statistics — not AI recognition, no confidence score), and each photo can be cropped/rotated before adding. No schema change, no new server actions.
- `server/src/schema.ts` + `drizzle/` — database schema (including the
  `sessions` table, `password_hash` on profiles, the `login_attempts`
  table, `photo_blob_key` on wardrobe items, the `loans`,
  `no_buy_challenges`, `resisted_purchases` and `runway_plans`
  tables, `wears_since_wash` on wardrobe items, and the
  `password_resets`, `reset_attempts` and `app_settings` tables) and
  migrations 0001–0014 (0008 adds production auth, 0009 adds login
  attempts, 0010 adds the wardrobe photo key, 0011 adds the swap /
  wash / runway / no-buy tables, 0012 initialises the wash spread
  for existing rows, 0013 adds password-reset, reset-attempt and
  app-settings tables, 0014 adds the Google `google_sub` link and
  the `google_oauth_states` table).
- No environment variables are needed (see `.env.example`); the three
  optional keys — a Google Gemini API key for the real vision scan
  (Profile → AI Scan Settings), the Google OAuth client ID +
  secret behind "Continue with Google" (Profile → Google Sign-In
  Settings), and the Resend API key + From address for standalone
  password-reset email (Profile → Email Settings) — are saved in
  the app, never as env vars.

Note: the client talks to the server actions through
`@hatch/space-sdk`, Muse's hosting SDK. Running WearWise fully
standalone outside Muse means replacing that thin RPC client
(`client/src/api.ts`) and the action host with your own HTTP server —
the action functions, models and UI need no changes. See `AUDIT.md`
(Security 7/10) for what is still open before a public launch:
observability/logging beyond the login rate limiting fixed in an
earlier version (password reset and true account deletion landed
2026-12-02).
