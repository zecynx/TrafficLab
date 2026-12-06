CREATE TABLE `report_snapshots` (
	`id` text PRIMARY KEY NOT NULL,
	`experiment_id` text NOT NULL,
	`computed_at` integer DEFAULT (unixepoch()) NOT NULL,
	`payload` text NOT NULL,
	`alerts` text NOT NULL,
	FOREIGN KEY (`experiment_id`) REFERENCES `experiments`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `report_snapshots_experiment_id_computed_at_idx` ON `report_snapshots` (`experiment_id`,`computed_at`);