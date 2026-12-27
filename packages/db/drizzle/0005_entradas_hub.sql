CREATE TABLE `entradas_hub` (
	`seq` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`tenant_id` text NOT NULL,
	`rodeio_id` text NOT NULL,
	`tipo` text NOT NULL,
	`registro_id` text NOT NULL,
	`criado_em` text NOT NULL,
	FOREIGN KEY (`tenant_id`) REFERENCES `tenants`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`rodeio_id`) REFERENCES `rodeios`(`id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "ck_entradas_hub_tipo" CHECK(tipo IN ('PRE_FILA', 'PAGAMENTO'))
);
--> statement-breakpoint
CREATE INDEX `idx_entradas_hub_rodeio` ON `entradas_hub` (`rodeio_id`,`seq`);--> statement-breakpoint
CREATE TABLE `entradas_hub_cursores` (
	`rodeio_id` text PRIMARY KEY NOT NULL,
	`seq` integer NOT NULL,
	`atualizado_em` text NOT NULL,
	FOREIGN KEY (`rodeio_id`) REFERENCES `rodeios`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE TRIGGER trg_entradas_hub_escopo BEFORE INSERT ON entradas_hub
WHEN NOT EXISTS (SELECT 1 FROM rodeios r WHERE r.id = NEW.rodeio_id AND r.tenant_id = NEW.tenant_id)
  OR (NEW.tipo = 'PRE_FILA' AND NOT EXISTS (SELECT 1 FROM pre_inscricoes_fila p WHERE p.id = NEW.registro_id AND p.rodeio_id = NEW.rodeio_id AND p.tenant_id = NEW.tenant_id))
  OR (NEW.tipo = 'PAGAMENTO' AND NOT EXISTS (SELECT 1 FROM inscricoes i WHERE i.id = NEW.registro_id AND i.rodeio_id = NEW.rodeio_id AND i.tenant_id = NEW.tenant_id))
BEGIN SELECT RAISE(ABORT, 'Entrada do Hub fora da entidade ou do rodeio'); END;
--> statement-breakpoint
CREATE TRIGGER trg_entradas_hub_sem_substituicao BEFORE INSERT ON entradas_hub
WHEN EXISTS (SELECT 1 FROM entradas_hub e WHERE e.seq = NEW.seq)
BEGIN SELECT RAISE(ABORT, 'Entrada do Hub ja registrada'); END;
--> statement-breakpoint
CREATE TRIGGER trg_entradas_hub_imutavel BEFORE UPDATE ON entradas_hub
BEGIN SELECT RAISE(ABORT, 'Entrada do Hub imutavel'); END;
--> statement-breakpoint
CREATE TRIGGER trg_entradas_hub_sem_exclusao BEFORE DELETE ON entradas_hub
BEGIN SELECT RAISE(ABORT, 'Registro protegido: exclusao fisica proibida'); END;
--> statement-breakpoint
CREATE TRIGGER trg_entradas_hub_cursores_avanco BEFORE UPDATE ON entradas_hub_cursores
WHEN NEW.rodeio_id IS NOT OLD.rodeio_id OR NEW.seq < OLD.seq
BEGIN SELECT RAISE(ABORT, 'O cursor de entradas nao pode voltar'); END;
--> statement-breakpoint
CREATE TRIGGER trg_entradas_hub_cursores_sem_substituicao BEFORE INSERT ON entradas_hub_cursores
WHEN EXISTS (SELECT 1 FROM entradas_hub_cursores c WHERE c.rodeio_id = NEW.rodeio_id)
BEGIN SELECT RAISE(ABORT, 'O cursor de entradas nao pode voltar'); END;
--> statement-breakpoint
CREATE TRIGGER trg_entradas_hub_cursores_sem_exclusao BEFORE DELETE ON entradas_hub_cursores
BEGIN SELECT RAISE(ABORT, 'Registro protegido: exclusao fisica proibida'); END;
