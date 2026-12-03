ALTER TABLE `profiles` ADD COLUMN `email_verified` integer DEFAULT 1 NOT NULL;
--> statement-breakpoint
ALTER TABLE `profiles` ADD COLUMN `consent_at` integer;
--> statement-breakpoint
CREATE TABLE `email_verifications` (
	`email` text PRIMARY KEY NOT NULL,
	`code_hash` text NOT NULL,
	`expires_at` integer NOT NULL,
	`created_at` integer NOT NULL,
	`delivery` text DEFAULT 'queued' NOT NULL
);
--> statement-breakpoint
CREATE TABLE `register_attempts` (
	`key` text PRIMARY KEY NOT NULL,
	`failed_count` integer DEFAULT 0 NOT NULL,
	`last_attempt_at` integer NOT NULL,
	`locked_until` integer
);
--> statement-breakpoint
CREATE TABLE `config_audit_log` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`actor_user_id` integer NOT NULL,
	`actor_email` text NOT NULL,
	`change` text NOT NULL,
	`created_at` integer NOT NULL
);
