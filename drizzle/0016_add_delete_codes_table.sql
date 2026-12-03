CREATE TABLE `delete_codes` (
	`email` text PRIMARY KEY NOT NULL,
	`code_hash` text NOT NULL,
	`expires_at` integer NOT NULL,
	`created_at` integer NOT NULL,
	`delivery` text DEFAULT 'queued' NOT NULL
);
