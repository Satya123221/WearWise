# Vesh

> Formerly **WearWise** — renamed 29 Nov 2026 because the WearWise name is already a live iOS app.

**Know what you own. Know what to wear. Know what to buy.**

An AI-powered personal wardrobe and shopping intelligence platform.
One wardrobe powers everything: the AI Stylist, outfit generator, Style DNA,
Snap & Style, Buy-or-Skip with duplicate detection and What-If simulation,
wardrobe gap analysis, Smart Shopping, Weather Stylist, Pack Smart and
Ask Vesh all read and write the same underlying data.

## Run it — standalone (no Muse runtime needed)

This is a standalone Bun + React + SQLite app. It runs on its own
server — no Muse hosting, no `@hatch/space-sdk`, no API keys.

```bash
bun install          # installs React, Drizzle, zod, Tailwind, …
bun run typecheck    # client + server, strict TypeScript
bun run build        # builds the server bundle + the client bundle
bun run start        # runs migrations, serves on http://localhost:3000
```

Then open <http://localhost:3000> and sign in (or use the one-tap
demo account). For development: `bun run dev` builds the client once
and restarts the server on file changes.

- `client/` — React client (`client/src/App.tsx` is the shell; shared models
  in `client/src/models/`, the central store in `client/src/store/`,
  services in `client/src/services/`). It talks to the server with plain
  `fetch` POSTs to `/api/actions` (`client/src/api.ts`).
- `server/src/actions.ts` — typed server actions; all intelligence lives here
  and computes from the user's real wardrobe rows.
- `server/src/server.ts` — the Bun HTTP server: serves the built client,
  dispatches `/api/actions`, serves uploaded photos at `/photos/*`.
- `server/src/runtime.ts` — the standalone runtime (database, migrations,
  disk-backed photo storage) that replaced the Muse hosting SDK.
- `server/src/schema.ts` — database schema (profiles, wardrobe_items,
  saved_outfits, buy_analyses, feedback, sessions, loans, …)
- `drizzle/` — SQL migrations 0001–0012, run automatically on startup.

Data lives in `data/` (created on first start; git-ignored):
`data/vesh.db` is the SQLite database, `data/photos/` holds uploaded
wardrobe photos. Override with `WEARWISE_DATA_DIR`, and the port with
`PORT` (default 3000). No environment variables or API keys are required
(see `.env.example`).

### Deploy it

Any host that can run a long-lived Bun process with a persistent disk
works — a small VPS, Railway, Render or Fly.io. The recipe is the same
everywhere:

1. Copy this folder to the host (or deploy from the GitHub repo).
2. `bun install && bun run build`
3. `PORT=3000 bun run start` (or `bun server/dist/server.js`), behind
   HTTPS (a reverse proxy such as Caddy or nginx, or the platform's
   built-in TLS). Point your domain at it.
4. Back up `data/` — it holds every account and photo. SQLite is a
   single file, so a nightly file copy is a valid backup.

What this does **not** include: no domain, no Search Console / sitemap
submission, and no public hosting — those are separate steps once a
domain exists. The app's public homepage is the only part Google can
index; the wardrobe, stylist and dashboard stay behind login, as with
any account-based app.

## Architecture

See **ARCHITECTURE.md** (system + Intelligence Layer) and
**AI_ARCHITECTURE.md** (per-feature AI status, provider abstraction,
future integration points).

```text
User
  ↓
Vesh State (React Context + useReducer — WearWiseProvider)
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
| Clothing scan (Add Clothing) | Mock AI — editable "starting guess", no fake confidence |
| Style DNA | Deterministic derivation from wardrobe + feedback |
| Outfit engine (5-factor scoring) | Deterministic, feedback-aware |
| Snap & Style | Mock AI scoring anchored on owned items |
| Buy / Skip, Duplicate Detector, What If | Deterministic over wardrobe rows |
| Gap analysis, insights, analytics | Deterministic derivation |
| Weather Stylist | Demo weather reading behind a service seam |
| Pack Smart | Deterministic capsule from owned pieces |
| Ask Vesh | Intent routing over the real services (incl. ROI / health / evolution) |
| Smart Shop | Real branded catalogue (Meta Catalog, India/INR) |
| Intelligence Layer | Unified engines — every outfit/purchase ships score + confidence + reasons; advanced feedback (rating + reason) updates preference weights that bias future picks |
| Wardrobe ROI / Health / Evaluation | Deterministic derivations, shown in the Intelligence hub |

## Future integration points (Tier 4)

- **Computer vision / CLIP / YOLO** → replace the scan guess in
  `analyzeClothing` and Snap & Style scoring behind the same action contract
- **LLM** → Ask Vesh's intent router is the seam
- **Weather API** → `weatherService` / `getWeatherOutfit`
- **Product APIs / affiliate feeds** → the `Product` model is source-agnostic
- **Firebase** → `storageService` is the only localStorage gateway;
  durable data already lives server-side
- **Virtual try-on / wardrobe video scanning** → new actions behind the
  existing service layer

## Known limitations

- The clothing scan is a starting guess, not real vision — the user reviews
  and corrects it before saving.
- Weather is a fixed demo reading, labelled as such in the UI.
- Seeded/demo pieces show fit "Regular" and formality-derived occasions
  until the user edits them; no per-product fit data is invented.
- **Sign-in is production auth** (since 2026-11-16): email + password
  accounts (PBKDF2-hashed server-side) with server sessions — every
  user-scoped action requires a live session matching the account, so
  rows can't be reached by guessing an id. The one-tap demo account
  stays passwordless and shared. Login rate limiting is fixed
  (AUDIT issue 10, 2026-11-21). Still open before a public launch:
  password reset and true account deletion — see **AUDIT.md** for the
  full senior technical audit (health scores, AI capability matrix,
  ranked issues, fix order).


---

## Push this code to GitHub

This zip is the complete, current Vesh source (including saved
uploaded clothes photos and the six new Unique Edge features —
Swap & Lend Circle, Wash & Care Coach, Event Runway Planner, Style
Time Machine, No-Buy Challenge and Rewear Impact Score), in one
`vesh/` folder. To put it on GitHub:

1. Unzip it, then go to <https://github.com/new> and create an empty
   repository named `Vesh` — do **not** tick "Add a README file"
   (this folder already has one).
2. Open a terminal inside the unzipped `vesh/` folder and run:

   ```bash
   git init
   git add .
   git commit -m "Vesh — six new Unique Edge features"
   git branch -M main
   git remote add origin https://github.com/<your-username>/Vesh.git
   git push -u origin main
   ```

3. When GitHub asks for a password, use a **personal access token**,
   not your account password: GitHub → Settings → Developer settings →
   Personal access tokens → generate one with `repo` scope, and paste
   that token as the password.

Already have the `Vesh` repo (Satya123221/Vesh)? Replace its
contents with this folder, then `git add .`, commit and `git push` —
or unzip over a fresh clone for a clean match.

## Running the code

Vesh is a standalone Bun + React app (see "Run it" above):

```bash
bun install
bun run typecheck   # client + server, strict TypeScript
bun run build       # builds the server bundle and the client bundle
bun run start       # migrations, then serves on http://localhost:3000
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
  stores it on disk under `data/photos/` with an unguessable key
  recorded on the wardrobe row (`photo_blob_key`); photos can be replaced or removed
  when editing an item, are deleted with the item, and are covered by
  Export / Delete My Data. The upload scan itself is still only a
  starting guess the user corrects — it is not real photo recognition.
  The six new Unique Edge features (since 2026-11-28) live here too:
  Swap & Lend Circle, Wash & Care Coach, Event Runway Planner, Style
  Time Machine, No-Buy Challenge (which really locks Smart Shop
  while it runs) and Rewear Impact Score — all computed from the
  user's real wardrobe rows. Honest limits: runway weather is the
  labelled demo-weather seam, impact and wash savings are labelled
  estimates over exact wear counts, and Time Machine starts with one
  month of demo history and grows with logged wears.
- `server/src/schema.ts` + `drizzle/` — database schema (including the
  `sessions` table, `password_hash` on profiles, the `login_attempts`
  table, `photo_blob_key` on wardrobe items, the `loans`,
  `no_buy_challenges`, `resisted_purchases` and `runway_plans`
  tables, and `wears_since_wash` on wardrobe items) and migrations
  0001–0012 (0008 adds production auth, 0009 adds login attempts,
  0010 adds the wardrobe photo key, 0011 adds the swap / wash /
  runway / no-buy tables, 0012 initialises the wash spread for
  existing rows).
- No API keys or environment variables are needed (see `.env.example`).

Note: this standalone build replaced the Muse hosting SDK with its own
runtime — the client talks to the server over plain `fetch` POSTs to
`/api/actions` (`client/src/api.ts`), and `server/src/runtime.ts`
provides the database (Drizzle + SQLite in `data/vesh.db`) and
disk-backed photo storage. The action functions, models and UI are
unchanged. See `AUDIT.md` (Security 7/10) for what is still open
before a public launch: password reset, true account deletion, and
observability/logging beyond the login rate limiting fixed in an
earlier version.
