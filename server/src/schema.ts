import { sql } from "drizzle-orm";
import { integer, real, sqliteTable, text, uniqueIndex } from "drizzle-orm/sqlite-core";

export const profiles = sqliteTable("profiles", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  name: text("name").notNull(),
  email: text("email").notNull().unique(),
  styleNotes: text("style_notes").notNull().default(""),
  /* Production auth (migration 0008): PBKDF2-HMAC-SHA256 password
     hash in the self-describing form "pbkdf2$iterations$salt$hash".
     Null for
     accounts created before password auth existed — their password
     is set only by claiming the account with the emailed claim code
     (requestClaimCode + login, audit L3) — and always null for the
     demo account. Plaintext passwords are never stored. */
  passwordHash: text("password_hash"),
  authProvider: text("auth_provider").notNull().default("password"), // password | demo | google
  /* Google sign-in (migration 0014): the Google account's subject id
     ("sub" claim of the verified ID token) once Google is linked to
     this account. Set when a Google-created account is made and when
     a verified Google sign-in first links to an existing password
     account; a later Google sign-in whose verified sub differs is
     refused, so a recycled email at Google can't take the account
     over. Null = Google not linked. */
  googleSub: text("google_sub"),
  /* Email verification (migration 0015): 1 = the account's email is
     verified (or predates verification — the migration defaults
     existing rows to 1, and Google-created accounts are verified by
     Google itself). New password registrations insert 0 and cannot
     sign in until verifyEmail redeems the emailed code. */
  emailVerified: integer("email_verified").notNull().default(1),
  /* Consent record (migration 0015): when this account accepted the
     Terms of Service + Privacy Policy and confirmed it is 18+ at
     signup. Null for accounts created before consent was recorded. */
  consentAt: integer("consent_at", { mode: "timestamp_ms" }),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

/* Server-side sessions (migration 0008). The client holds a random
   256-bit token; only its SHA-256 hash is stored here, so a database
   leak does not leak usable tokens. Every user-scoped action must
   present a live session whose user_id matches the requested rows —
   the userId in a request is a claim the session has to back up. */
export const sessions = sqliteTable("sessions", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  userId: integer("user_id").notNull(),
  tokenHash: text("token_hash").notNull().unique(),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
  expiresAt: integer("expires_at", { mode: "timestamp_ms" }).notNull(),
  lastSeenAt: integer("last_seen_at", { mode: "timestamp_ms" }),
});

/* Login rate limiting (migration 0009, AUDIT issue 10): one row per
   lowercased email with recent sign-in failures. Keyed by email in
   its own table — not fields on profiles — because addresses with
   no account must throttle too, and the lockout response must never
   reveal whether an account exists. 5 failures within 15 minutes
   sets locked_until 15 minutes out; a successful login deletes the
   row. */
export const loginAttempts = sqliteTable("login_attempts", {
  email: text("email").primaryKey(),
  failedCount: integer("failed_count").notNull().default(0),
  lastAttemptAt: integer("last_attempt_at", { mode: "timestamp_ms" }).notNull(),
  lockedUntil: integer("locked_until", { mode: "timestamp_ms" }),
});

/* Password reset (migration 0013): one live reset code per email.
   Only the SHA-256 hash of the 6-digit code is stored — the plaintext
   code exists only in the email the user's agent sends via Gmail and
   in the request that redeems it. Codes expire after 10 minutes and
   are deleted on use (single-use). `delivery` records how the send
   went ("task-started" / "task-failed" when the agent-Gmail path
   sent it, "resend:<message id>" / "resend-failed" when the
   standalone Resend path did, "no-email-channel" when no sender
   was available at all) for honest reporting; the request action's
   response never reveals any of this. */
export const passwordResets = sqliteTable("password_resets", {
  email: text("email").primaryKey(),
  codeHash: text("code_hash").notNull(),
  expiresAt: integer("expires_at", { mode: "timestamp_ms" }).notNull(),
  createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
  delivery: text("delivery").notNull().default("queued"),
});

/* Reset-attempt throttling (migration 0013): same shape and rule as
   login_attempts — 5 failed code entries within 15 minutes locks
   reset attempts for that email for 15 minutes — but a separate
   table, so a reset lock never blocks sign-in and vice versa. */
export const resetAttempts = sqliteTable("reset_attempts", {
  email: text("email").primaryKey(),
  failedCount: integer("failed_count").notNull().default(0),
  lastAttemptAt: integer("last_attempt_at", { mode: "timestamp_ms" }).notNull(),
  lockedUntil: integer("locked_until", { mode: "timestamp_ms" }),
});

/* Server-side app settings (migration 0013): key/value rows the
   client never sees. Today: the Open-Meteo weather cache for Pune
   ("weather:pune"), the user's Google Gemini API key for the real
   vision scan ("gemini_api_key"), the Google sign-in OAuth
   credentials ("google_oauth_client_id" / "google_oauth_client_
   secret" / "google_oauth_redirect_uri"), and the Resend
   credentials for standalone password-reset email
   ("resend_api_key" / "resend_from_address"), the app owner's user
   id ("owner_user_id", migration 0015 — the first non-demo password
   account; only that account may change the secrets above) and the
   grievance officer's public contact email ("grievance_email",
   migration 0015; a clearly-marked placeholder until the owner sets
   a real one). Migration 0016's next-tier fixes add non-secret
   counters in the same table: password-reset request windows
   ("resetreq:<email>"), the Google flow-start window
   ("googleauth:starts"), and per-account Gemini vision usage
   ("visionday:<userId>:<date>" / — the day counter is now one JSON
   value {"c": <calls>, "last": <ms of last call>} claimed atomically
   (audit H-NEW3); a legacy plain-integer row still parses. The
   separate "visionlast:<userId>" cooldown stamps are no longer
   written — the janitor still sweeps the stale ones. Audit H-NEW4
   adds two more counters claimed in the same atomic statement:
   the server-wide daily cap ("visionglobal:<date>", {"c": n},
   200/day) and the per-demo-session sub-budget
   ("visiondemo:<sessionTokenHash>:<date>", {"c": n, "last": ms},
   5/session/day, keyed by the session-token SHA-256 hash, never
   the token itself).) — all
   small values, pruned by the janitor. Secrets are stored only
   here, are never returned by any action (settings actions report
   only whether one is configured; the OAuth client ID — public by
   design in OAuth — is the one value a settings action may show),
   and never enter the client bundle. The three provider secrets
   (Gemini key, Google client secret, Resend key) are additionally
   encrypted at rest (audit M2) whenever the server has a
   VESH_SETTINGS_KEY environment variable: their stored values are
   "enc:v1:…" AES-256-GCM ciphertext, decrypted transparently on
   read by getSecretSetting; without that env key they remain
   plaintext and the settings GETs report that honestly
   (secretsEncrypted: false) so the owner sees the warning. */
export const appSettings = sqliteTable("app_settings", {
  key: text("key").primaryKey(),
  value: text("value").notNull(),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

/* Google sign-in, in-flight flows (migration 0014): one row per
   "Continue with Google" attempt started by startGoogleAuth. Only
   the SHA-256 hash of the random state value is stored (the raw
   state travels in the Google redirect URL); the nonce is compared
   against the verified ID token's nonce claim at the callback. Rows
   are single-use — the callback deletes its row before exchanging
   the code — and expire after 10 minutes. */
export const googleOauthStates = sqliteTable("google_oauth_states", {
  stateHash: text("state_hash").primaryKey(),
  nonce: text("nonce").notNull(),
  createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
  expiresAt: integer("expires_at", { mode: "timestamp_ms" }).notNull(),
});

/* Email verification at registration (migration 0015): one live
   verification code per email, exactly the password-reset shape —
   only the SHA-256 hash of the 6-digit code is stored, codes expire
   after 10 minutes, are deleted on use (single-use), and `delivery`
   records how the send went (same vocabulary as password_resets).
   The account row exists from registration but stays unusable
   (profiles.email_verified = 0, login refuses generically) until
   the code is redeemed. */
export const emailVerifications = sqliteTable("email_verifications", {
  email: text("email").primaryKey(),
  codeHash: text("code_hash").notNull(),
  expiresAt: integer("expires_at", { mode: "timestamp_ms" }).notNull(),
  createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
  delivery: text("delivery").notNull().default("queued"),
});

/* Account-deletion confirmation codes for Google-only accounts
   (migration 0016, audit H9): a Google-only account has no password
   to confirm deletion with, and typing its own email was too weak
   (the address is shown in its own Profile). Instead a fresh
   6-digit code is emailed to the account address — same shape and
   rules as password_resets / email_verifications (only the SHA-256
   hash stored, 10-minute expiry, single-use, `delivery` records how
   the send went). It lives in its OWN table so a deletion code can
   never be redeemed as a password-reset or verification code. */
export const deleteCodes = sqliteTable("delete_codes", {
  email: text("email").primaryKey(),
  codeHash: text("code_hash").notNull(),
  expiresAt: integer("expires_at", { mode: "timestamp_ms" }).notNull(),
  createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
  delivery: text("delivery").notNull().default("queued"),
});

/* Lockout unlock codes (migration 0017, audit M1): the escape hatch
   for the per-email login / reset lockouts. When an email is locked
   out, requestUnlockCode emails a fresh 6-digit code to the
   account's address and redeemUnlockCode clears BOTH lockout
   counters (login_attempts + reset_attempts) for that email. Same
   shape and rules as the other code tables — only the SHA-256 hash
   stored, 10-minute expiry, single-use, `delivery` records how the
   send went — in its OWN table so an unlock code can never be
   redeemed as a reset, verification or deletion code. */
export const unlockCodes = sqliteTable("unlock_codes", {
  email: text("email").primaryKey(),
  codeHash: text("code_hash").notNull(),
  expiresAt: integer("expires_at", { mode: "timestamp_ms" }).notNull(),
  createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
  delivery: text("delivery").notNull().default("queued"),
});

/* Registration + verification throttling (migration 0015): one row
   per throttle key. Keys are "reg:<email>" (registration attempts
   per email), "verify:<email>" (failed verification-code entries
   per email) and "reg:global" (a server-wide registration cap —
   the action runtime exposes no client IP, so the per-IP dimension
   is enforced as this global bucket plus the per-email lock; see
   ARCHITECTURE.md). Same rule as login_attempts: 5 failures inside
   15 minutes locks the key for 15 minutes (the global bucket uses a
   higher cap, set in actions.ts). */
export const registerAttempts = sqliteTable("register_attempts", {
  key: text("key").primaryKey(),
  failedCount: integer("failed_count").notNull().default(0),
  lastAttemptAt: integer("last_attempt_at", { mode: "timestamp_ms" }).notNull(),
  lockedUntil: integer("locked_until", { mode: "timestamp_ms" }),
});

/* Owner config audit log (migration 0015): one row per change to
   the app's global configuration (provider secrets, grievance
   contact) — who made it, what changed, when. Written only by the
   owner-gated settings actions; readable only by the owner
   (getConfigAuditLog). Secret VALUES are never logged — only the
   fact and kind of the change. */
export const configAuditLog = sqliteTable("config_audit_log", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  actorUserId: integer("actor_user_id").notNull(),
  actorEmail: text("actor_email").notNull(),
  change: text("change").notNull(),
  createdAt: integer("created_at", { mode: "timestamp_ms" }).notNull(),
});

export const wardrobeItems = sqliteTable("wardrobe_items", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  userId: integer("user_id").notNull(),
  brand: text("brand").notNull().default(""),
  productUrl: text("product_url"),
  retailer: text("retailer").notNull().default(""),
  name: text("name").notNull(),
  category: text("category").notNull(),
  slot: text("slot").notNull(), // top | bottom | shoes | outerwear | accessory | ethnic
  color: text("color").notNull(),
  colorHex: text("color_hex").notNull().default("#888888"),
  pattern: text("pattern").notNull().default("Solid"),
  material: text("material").notNull().default("Cotton"),
  style: text("style").notNull().default("Casual"),
  fit: text("fit").notNull().default("Regular"), // Slim | Regular | Relaxed | Oversized
  occasions: text("occasions").notNull().default("[]"), // JSON string[] of occasion labels
  season: text("season").notNull().default("All Season"),
  formality: integer("formality").notNull().default(2), // 1 casual .. 5 formal
  price: real("price").notNull().default(0), // selling / price paid (₹)
  mrp: real("mrp"), // Indian MRP (₹) when listed; null = no MRP/discount listed
  wornCount: integer("worn_count").notNull().default(0),
  lastWornAt: integer("last_worn_at", { mode: "timestamp_ms" }),
  favorite: integer("favorite").notNull().default(0),
  imageKey: text("image_key"), // hero | overshirt | blacktee | null (color tile)
  /* The user's own uploaded photo for this piece (migration 0010).
     Only the blob key is stored here — the image bytes live in blob
     storage under a per-user key (wardrobe-photos/u<userId>/…) and
     are served only through actions gated by that user's session.
     Null = no uploaded photo; the item falls back to imageKey / the
     colour tile. The blob is deleted when the photo is replaced or
     removed, when the item is deleted, and by Delete My Data. */
  photoBlobKey: text("photo_blob_key"),
  /* Wash & Care Coach (migration 0011): wears accumulated since the
     last wash the user logged here. Bumped everywhere worn_count is
     bumped (wearOutfit / logWear / logChallengeWear); reset to 0 by
     markWashed. Pre-existing rows were initialised by migration 0012
     to worn_count mod (wash interval + 1) — the same spread new seeds
     get — since WearWise has no wash history for them; the user
     corrects any piece by marking it washed. */
  wearsSinceWash: integer("wears_since_wash").notNull().default(0),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

export const savedOutfits = sqliteTable("saved_outfits", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  userId: integer("user_id").notNull(),
  title: text("title").notNull(),
  itemIds: text("item_ids").notNull(), // JSON array of item ids
  occasion: text("occasion").notNull().default(""),
  matchScore: integer("match_score").notNull().default(0),
  explanation: text("explanation").notNull().default(""),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

export const buyAnalyses = sqliteTable("buy_analyses", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  userId: integer("user_id").notNull(),
  productName: text("product_name").notNull(),
  price: real("price").notNull().default(0),
  mrp: real("mrp"),
  verdict: text("verdict").notNull(), // BUY | CONSIDER | SKIP
  score: integer("score").notNull(),
  reasons: text("reasons").notNull().default("[]"), // JSON string[]
  cautions: text("cautions").notNull().default("[]"),
  verdictText: text("verdict_text").notNull().default(""),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

/* Repeat Radar: one row per outfit actually worn, with the social
   context (occasion / audience / location) a plain wear count can't
   carry. Repeat warnings are computed from these rows at read time. */
export const wearLogs = sqliteTable("wear_logs", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  userId: integer("user_id").notNull(),
  itemIds: text("item_ids").notNull(), // JSON array of wardrobe item ids
  occasion: text("occasion").notNull().default(""),
  audience: text("audience").notNull().default(""), // who saw it — "College friends", "Placement panel"…
  location: text("location").notNull().default(""),
  wornAt: integer("worn_at", { mode: "timestamp_ms" }).notNull(),
});

/* One Item, 7 Ways: the active 30-day challenge for one neglected piece.
   Progress (wears logged, streak) is stored because it is user action
   history, not derivable from the wardrobe rows alone. */
export const itemChallenges = sqliteTable("item_challenges", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  userId: integer("user_id").notNull(),
  itemId: integer("item_id").notNull(),
  startedAt: integer("started_at", { mode: "timestamp_ms" }).notNull(),
  targetDays: integer("target_days").notNull().default(30),
  targetWears: integer("target_wears").notNull().default(7),
  wearsLogged: integer("wears_logged").notNull().default(0),
  streak: integer("streak").notNull().default(0),
  lastWearAt: integer("last_wear_at", { mode: "timestamp_ms" }),
  status: text("status").notNull().default("active"), // active | completed
});

/* Tomorrow, Laid Out: tonight's saved plan for tomorrow's date
   (planDate = YYYY-MM-DD of the day the outfit is FOR). One plan per
   user per date; laying out again replaces that date's plan. */
export const tomorrowPlans = sqliteTable("tomorrow_plans", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  userId: integer("user_id").notNull(),
  planDate: text("plan_date").notNull(),
  occasion: text("occasion").notNull().default(""),
  weatherLabel: text("weather_label").notNull().default(""),
  itemIds: text("item_ids").notNull(), // JSON array of wardrobe item ids
  note: text("note").notNull().default(""),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

/* Swap & Lend Circle (migration 0011): one row per lend of a wardrobe
   piece to a named person. returned_at null = still out. Credits are
   derived at read time (10 per return, +5 when back on or before the
   due date) — never stored, so they can't drift from the history. */
export const loans = sqliteTable("loans", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  userId: integer("user_id").notNull(),
  itemId: integer("item_id").notNull(),
  borrower: text("borrower").notNull(),
  note: text("note").notNull().default(""),
  lentAt: integer("lent_at", { mode: "timestamp_ms" }).notNull(),
  dueAt: integer("due_at", { mode: "timestamp_ms" }).notNull(),
  returnedAt: integer("returned_at", { mode: "timestamp_ms" }),
}, (t) => [
  /* One active loan per piece (audit L5/H-NEW3, migration 0018):
     a piece already out can't be lent twice. The partial unique
     index is the hard guard behind lendItem's conditional insert —
     it fires only while returned_at is null, so a returned piece
     lends again freely. */
  uniqueIndex("loans_one_active_per_piece").on(t.userId, t.itemId)
    .where(sql`${t.returnedAt} is null`),
]);

/* No-Buy Challenge (migration 0011): one active challenge per user.
   Status flips to "completed" at read time once target_days have
   elapsed; "ended" is the user quitting early. While a challenge is
   active, Smart Shop is locked client-side. */
export const noBuyChallenges = sqliteTable("no_buy_challenges", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  userId: integer("user_id").notNull(),
  startedAt: integer("started_at", { mode: "timestamp_ms" }).notNull(),
  targetDays: integer("target_days").notNull().default(30),
  status: text("status").notNull().default("active"), // active | ended
  endedAt: integer("ended_at", { mode: "timestamp_ms" }),
});

/* No-Buy Challenge: one row per purchase the user resisted during a
   challenge — the ₹ saved total is the sum of these real, user-logged
   rows, never an invented average. */
export const resistedPurchases = sqliteTable("resisted_purchases", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  userId: integer("user_id").notNull(),
  challengeId: integer("challenge_id").notNull(),
  label: text("label").notNull(),
  price: real("price").notNull().default(0),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
}, (t) => [
  /* Once per day per label (audit M4/H-NEW3, migration 0018): the
     same temptation (label, case-insensitive) counts at most once
     per UTC day per challenge. The expression unique index is the
     hard guard behind logResistedPurchase's conditional insert —
     it uses the same label/day test the action does. */
  uniqueIndex("resisted_purchases_one_per_day").on(
    t.challengeId,
    sql`lower(trim(${t.label}))`,
    sql`date(${t.createdAt} / 1000, 'unixepoch')`,
  ),
]);

/* Event Runway Planner (migration 0011): a saved multi-day plan.
   days_json = [{ label, date, occasion, weatherLabel, itemIds }] —
   the plan is a snapshot of intent; outfits are re-resolved against
   the live wardrobe at read time so edits/deletes degrade gracefully,
   exactly like tomorrow_plans. */
export const runwayPlans = sqliteTable("runway_plans", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  userId: integer("user_id").notNull(),
  eventType: text("event_type").notNull(),
  title: text("title").notNull(),
  daysJson: text("days_json").notNull(),
  checklistJson: text("checklist_json").notNull().default("[]"),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

export const feedback = sqliteTable("feedback", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  userId: integer("user_id").notNull(),
  kind: text("kind").notNull(), // worn | saved | liked | skipped
  detail: text("detail").notNull().default(""),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});
