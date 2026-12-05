CREATE TABLE `event_dedup` (
	`event_id` text PRIMARY KEY NOT NULL,
	`created_at` integer DEFAULT (unixepoch()) NOT NULL
);
--> statement-breakpoint
CREATE TABLE `event_webhooks` (
	`tenant_id` text PRIMARY KEY NOT NULL,
	`url` text NOT NULL,
	`created_at` integer DEFAULT (unixepoch()) NOT NULL
);
--> statement-breakpoint
CREATE TABLE `experiment_metrics` (
	`id` text PRIMARY KEY NOT NULL,
	`experiment_id` text NOT NULL,
	`metric_id` text NOT NULL,
	`is_primary` integer DEFAULT false NOT NULL,
	`created_at` integer DEFAULT (unixepoch()) NOT NULL,
	FOREIGN KEY (`experiment_id`) REFERENCES `experiments`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`metric_id`) REFERENCES `metric_definitions`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE UNIQUE INDEX `exp_metrics_one_primary_idx` ON `experiment_metrics` (`experiment_id`) WHERE "experiment_metrics"."is_primary" = true;--> statement-breakpoint
CREATE UNIQUE INDEX `experiment_metrics_experiment_id_metric_id_unique` ON `experiment_metrics` (`experiment_id`,`metric_id`);--> statement-breakpoint
CREATE TABLE `metric_definitions` (
	`id` text PRIMARY KEY NOT NULL,
	`tenant_id` text NOT NULL,
	`name` text NOT NULL,
	`event_name` text NOT NULL,
	`aggregation` text NOT NULL,
	`denominator_event` text,
	`value_path` text,
	`direction` text NOT NULL,
	`is_guardrail` integer DEFAULT false NOT NULL,
	`created_at` integer DEFAULT (unixepoch()) NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `metric_definitions_tenant_id_name_unique` ON `metric_definitions` (`tenant_id`,`name`);--> statement-breakpoint
CREATE TABLE `rollups` (
	`id` text PRIMARY KEY NOT NULL,
	`experiment_id` text NOT NULL,
	`variant_key` text NOT NULL,
	`metric_id` text NOT NULL,
	`day` text NOT NULL,
	`source` text NOT NULL,
	`numerator` real DEFAULT 0 NOT NULL,
	`denominator` real DEFAULT 0 NOT NULL,
	FOREIGN KEY (`experiment_id`) REFERENCES `experiments`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`metric_id`) REFERENCES `metric_definitions`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE UNIQUE INDEX `rollups_experiment_variant_metric_day_source_unique` ON `rollups` (`experiment_id`,`variant_key`,`metric_id`,`day`,`source`);