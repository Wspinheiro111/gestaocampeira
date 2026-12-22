CREATE TABLE `hub_authorities` (
	`rodeio_id` text PRIMARY KEY NOT NULL,
	`tenant_id` text NOT NULL,
	`device_id` text NOT NULL,
	`claimed_at` text NOT NULL,
	FOREIGN KEY (`rodeio_id`) REFERENCES `rodeios`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`tenant_id`) REFERENCES `tenants`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE TRIGGER hub_authorities_scope_insert BEFORE INSERT ON hub_authorities
WHEN NOT EXISTS (SELECT 1 FROM rodeios WHERE id = NEW.rodeio_id AND tenant_id = NEW.tenant_id)
BEGIN SELECT RAISE(ABORT, 'Autoridade fora do tenant e rodeio'); END;
--> statement-breakpoint
CREATE TRIGGER hub_authorities_no_update BEFORE UPDATE ON hub_authorities
BEGIN SELECT RAISE(ABORT, 'Autoridade do Hub é imutável'); END;
--> statement-breakpoint
CREATE TRIGGER hub_authorities_no_delete BEFORE DELETE ON hub_authorities
BEGIN SELECT RAISE(ABORT, 'Autoridade do Hub é imutável'); END;
--> statement-breakpoint
CREATE TRIGGER hub_authorities_no_replace BEFORE INSERT ON hub_authorities
WHEN EXISTS (SELECT 1 FROM hub_authorities WHERE rodeio_id = NEW.rodeio_id)
BEGIN SELECT RAISE(ABORT, 'Autoridade do rodeio já registrada'); END;
