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
- **Profile**: Export / Reset Demo / Delete My Data controls.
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
  actual pairs). Weather per day uses the same deterministic
  demo-weather seam, labelled demo in the UI. Saved plans re-resolve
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
  AUDIT.md issue 10). Remaining: password reset (needs an email
  channel), true account deletion — see AUDIT.md.
- All inputs are validated with Zod schemas (lengths, ranges, enums)
  on every action; prices and counts are range-capped.
- No API keys exist today and none are in the client bundle;
  `.env.example` documents the future server-side variables.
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

## Performance (§30)

- Selectors are pure and memoized by React Query's cache; the
  Intelligence hub is two queries (`getIntelligence`,
  `getWardrobeROI`), not per-widget calls.
- Lists are capped server-side; ROI renders top 8 with an explicit
  “show all” instead of paginating silently.
