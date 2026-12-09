CREATE TABLE `trust_policies` (
	`tenant_id` text NOT NULL,
	`action` text NOT NULL,
	`mode` text DEFAULT 'auto' NOT NULL,
	PRIMARY KEY(`tenant_id`, `action`)
);
