CREATE TABLE `link_configs` (
	`id` text PRIMARY KEY NOT NULL,
	`tenant_id` text NOT NULL,
	`type` text NOT NULL,
	`name` text NOT NULL,
	`endpoint` text NOT NULL,
	`token_ciphertext` text,
	`created_at` integer DEFAULT (unixepoch()) NOT NULL
);
