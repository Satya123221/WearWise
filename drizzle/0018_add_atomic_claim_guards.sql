CREATE UNIQUE INDEX "loans_one_active_per_piece" ON "loans" ("user_id", "item_id") WHERE "returned_at" IS NULL;
--> statement-breakpoint
CREATE UNIQUE INDEX "resisted_purchases_one_per_day" ON "resisted_purchases" ("challenge_id", lower(trim("label")), date("created_at" / 1000, 'unixepoch'));
