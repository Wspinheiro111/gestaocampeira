CREATE TABLE `codigos_instalacao` (
	`id` text PRIMARY KEY NOT NULL,
	`tenant_id` text NOT NULL,
	`nome` text NOT NULL,
	`device_id` text NOT NULL,
	`codigo_hash` text NOT NULL,
	`criado_por` text NOT NULL,
	`expira_em` text NOT NULL,
	`usado_em` text,
	`cancelado_em` text,
	`created_at` text NOT NULL,
	FOREIGN KEY (`tenant_id`) REFERENCES `tenants`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`criado_por`) REFERENCES `usuarios`(`id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "ck_codigos_instalacao_validade" CHECK(expira_em > created_at),
	CONSTRAINT "ck_codigos_instalacao_desfecho" CHECK(usado_em IS NULL OR cancelado_em IS NULL)
);
--> statement-breakpoint
CREATE UNIQUE INDEX `uq_codigos_instalacao_codigo` ON `codigos_instalacao` (`codigo_hash`);--> statement-breakpoint
CREATE UNIQUE INDEX `uq_codigos_instalacao_device` ON `codigos_instalacao` (`device_id`) WHERE cancelado_em IS NULL;--> statement-breakpoint
CREATE INDEX `idx_codigos_instalacao_tenant` ON `codigos_instalacao` (`tenant_id`,`created_at`);--> statement-breakpoint
CREATE TABLE `computadores_parque` (
	`device_id` text PRIMARY KEY NOT NULL,
	`tenant_id` text NOT NULL,
	`codigo_id` text NOT NULL,
	`nome` text NOT NULL,
	`maquina` text NOT NULL,
	`versao` text NOT NULL,
	`endereco` text,
	`certificado_pem` text,
	`conferencia_json` text,
	`conferido_em` text,
	`instalado_em` text NOT NULL,
	`retirado_em` text,
	`retirado_por` text,
	FOREIGN KEY (`tenant_id`) REFERENCES `tenants`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`codigo_id`) REFERENCES `codigos_instalacao`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`retirado_por`) REFERENCES `usuarios`(`id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "ck_computadores_parque_retirada" CHECK((retirado_em IS NULL) = (retirado_por IS NULL)),
	CONSTRAINT "ck_computadores_parque_conferencia" CHECK((conferencia_json IS NULL) = (conferido_em IS NULL)),
	CONSTRAINT "ck_computadores_parque_endereco" CHECK(endereco IS NULL OR endereco GLOB 'https://[0-9]*')
);
--> statement-breakpoint
CREATE UNIQUE INDEX `uq_computadores_parque_codigo` ON `computadores_parque` (`codigo_id`);--> statement-breakpoint
CREATE INDEX `idx_computadores_parque_tenant` ON `computadores_parque` (`tenant_id`,`instalado_em`);
--> statement-breakpoint
-- Quem poe um computador novo no parque e a direcao do CTG. O codigo nasce aberto e termina uma vez so: usado ou cancelado.
CREATE TRIGGER trg_codigos_instalacao_insert BEFORE INSERT ON codigos_instalacao
WHEN NEW.usado_em IS NOT NULL OR NEW.cancelado_em IS NOT NULL
  OR EXISTS (SELECT 1 FROM codigos_instalacao c WHERE c.id = NEW.id OR c.codigo_hash = NEW.codigo_hash OR (c.device_id = NEW.device_id AND c.cancelado_em IS NULL))
  OR EXISTS (SELECT 1 FROM computadores_parque p WHERE p.device_id = NEW.device_id)
  OR EXISTS (SELECT 1 FROM tenants t WHERE t.id = NEW.tenant_id AND t.slug = 'plataforma')
  OR NOT EXISTS (SELECT 1 FROM usuarios u WHERE u.id = NEW.criado_por AND u.tenant_id = NEW.tenant_id AND u.role IN ('PATRAO', 'DIRETOR_CAMPEIRO') AND u.ativo = 1)
BEGIN SELECT RAISE(ABORT, 'Codigo de instalacao invalido ou repetido'); END;
--> statement-breakpoint
CREATE TRIGGER trg_codigos_instalacao_update BEFORE UPDATE ON codigos_instalacao
WHEN OLD.usado_em IS NOT NULL OR OLD.cancelado_em IS NOT NULL
  OR NEW.id IS NOT OLD.id OR NEW.tenant_id IS NOT OLD.tenant_id OR NEW.nome IS NOT OLD.nome OR NEW.device_id IS NOT OLD.device_id OR NEW.codigo_hash IS NOT OLD.codigo_hash
  OR NEW.criado_por IS NOT OLD.criado_por OR NEW.expira_em IS NOT OLD.expira_em OR NEW.created_at IS NOT OLD.created_at
BEGIN SELECT RAISE(ABORT, 'Codigo de instalacao: mudanca nao permitida'); END;
--> statement-breakpoint
CREATE TRIGGER trg_codigos_instalacao_sem_exclusao BEFORE DELETE ON codigos_instalacao
BEGIN SELECT RAISE(ABORT, 'Registro protegido: exclusao fisica proibida'); END;
--> statement-breakpoint
-- So entra computador com codigo usado do mesmo CTG, para a mesma identidade.
CREATE TRIGGER trg_computadores_parque_insert BEFORE INSERT ON computadores_parque
WHEN NEW.retirado_em IS NOT NULL
  OR EXISTS (SELECT 1 FROM computadores_parque p WHERE p.device_id = NEW.device_id OR p.codigo_id = NEW.codigo_id)
  OR NOT EXISTS (SELECT 1 FROM codigos_instalacao c WHERE c.id = NEW.codigo_id AND c.tenant_id = NEW.tenant_id AND c.device_id = NEW.device_id AND c.nome = NEW.nome AND c.usado_em IS NOT NULL)
BEGIN SELECT RAISE(ABORT, 'Computador do parque sem codigo de instalacao valido'); END;
--> statement-breakpoint
-- O computador retirado fica como estava, para a historia do parque, e nao volta com a mesma identidade.
CREATE TRIGGER trg_computadores_parque_update BEFORE UPDATE ON computadores_parque
WHEN OLD.retirado_em IS NOT NULL
  OR NEW.device_id IS NOT OLD.device_id OR NEW.tenant_id IS NOT OLD.tenant_id OR NEW.codigo_id IS NOT OLD.codigo_id OR NEW.nome IS NOT OLD.nome OR NEW.instalado_em IS NOT OLD.instalado_em
  OR (NEW.retirado_em IS NOT NULL AND NOT EXISTS (SELECT 1 FROM usuarios u WHERE u.id = NEW.retirado_por AND u.tenant_id = NEW.tenant_id AND u.role IN ('PATRAO', 'DIRETOR_CAMPEIRO') AND u.ativo = 1))
BEGIN SELECT RAISE(ABORT, 'Computador do parque: mudanca nao permitida'); END;
--> statement-breakpoint
CREATE TRIGGER trg_computadores_parque_sem_exclusao BEFORE DELETE ON computadores_parque
BEGIN SELECT RAISE(ABORT, 'Registro protegido: exclusao fisica proibida'); END;
