CREATE TABLE `qj_rounds` (
	`id` text PRIMARY KEY NOT NULL,
	`experiment_id` text NOT NULL,
	`variant_key` text NOT NULL,
	`batch` integer NOT NULL,
	`qj_round_id` text,
	`qj_project_id` text,
	`status` text NOT NULL,
	`metrics` text,
	`error` text,
	`created_at` integer DEFAULT (unixepoch()) NOT NULL,
	FOREIGN KEY (`experiment_id`) REFERENCES `experiments`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE UNIQUE INDEX `qj_rounds_experiment_variant_batch_unique` ON `qj_rounds` (`experiment_id`,`variant_key`,`batch`);