CREATE TABLE `dimension_sets` (
	`id` text PRIMARY KEY NOT NULL,
	`dimensions_json` text NOT NULL,
	`device` text NOT NULL,
	`market` text NOT NULL,
	`category_l1` text NOT NULL,
	`intent_type` text NOT NULL,
	`created_at` integer DEFAULT (unixepoch()) NOT NULL
);
--> statement-breakpoint
CREATE INDEX `dimension_sets_device_idx` ON `dimension_sets` (`device`);--> statement-breakpoint
CREATE INDEX `dimension_sets_market_idx` ON `dimension_sets` (`market`);--> statement-breakpoint
CREATE INDEX `dimension_sets_category_l1_idx` ON `dimension_sets` (`category_l1`);--> statement-breakpoint
CREATE INDEX `dimension_sets_intent_type_idx` ON `dimension_sets` (`intent_type`);--> statement-breakpoint
CREATE TABLE `rollup_facts` (
	`id` text PRIMARY KEY NOT NULL,
	`experiment_id` text NOT NULL,
	`variant_key` text NOT NULL,
	`metric_id` text NOT NULL,
	`day` text NOT NULL,
	`source` text NOT NULL,
	`dimension_set_id` text NOT NULL,
	`numerator` real DEFAULT 0 NOT NULL,
	`denominator` real DEFAULT 0 NOT NULL,
	`sum_squares` real DEFAULT 0 NOT NULL,
	`event_count` integer DEFAULT 0 NOT NULL,
	`exposure_count` integer DEFAULT 0 NOT NULL,
	`triggered_count` integer DEFAULT 0 NOT NULL,
	FOREIGN KEY (`experiment_id`) REFERENCES `experiments`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`metric_id`) REFERENCES `metric_definitions`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`dimension_set_id`) REFERENCES `dimension_sets`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `rollup_facts_experiment_dimension_idx` ON `rollup_facts` (`experiment_id`,`dimension_set_id`,`metric_id`,`day`);--> statement-breakpoint
CREATE UNIQUE INDEX `rollup_facts_experiment_variant_metric_day_source_dimension_unique` ON `rollup_facts` (`experiment_id`,`variant_key`,`metric_id`,`day`,`source`,`dimension_set_id`);