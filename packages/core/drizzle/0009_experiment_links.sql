CREATE TABLE `experiment_links` (
	`experiment_id` text PRIMARY KEY NOT NULL,
	`link_id` text,
	`qj_enabled` integer DEFAULT false NOT NULL,
	`qj_queries_csv` text,
	`sb_enabled` integer DEFAULT false NOT NULL,
	FOREIGN KEY (`experiment_id`) REFERENCES `experiments`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`link_id`) REFERENCES `link_configs`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `experiment_links_link_id_idx` ON `experiment_links` (`link_id`);--> statement-breakpoint
CREATE TABLE `variant_qj_data` (
	`experiment_id` text NOT NULL,
	`variant_key` text NOT NULL,
	`results_csv` text NOT NULL,
	PRIMARY KEY(`experiment_id`, `variant_key`),
	FOREIGN KEY (`experiment_id`) REFERENCES `experiments`(`id`) ON UPDATE no action ON DELETE cascade
);
