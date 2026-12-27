CREATE TABLE `lacadores_entidade` (
	`tenant_id` text NOT NULL,
	`cpf` text NOT NULL,
	`nome` text NOT NULL,
	`data_nascimento` text,
	`genero` text,
	PRIMARY KEY(`tenant_id`, `cpf`),
	FOREIGN KEY (`tenant_id`) REFERENCES `tenants`(`id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "ck_lacadores_entidade_cpf" CHECK(length(cpf) = 11 AND cpf NOT GLOB '*[^0-9]*'),
	CONSTRAINT "ck_lacadores_entidade_genero" CHECK(genero IS NULL OR genero IN ('M', 'F'))
);
--> statement-breakpoint
CREATE TABLE `ligacoes_gestaoctg` (
	`tenant_id` text PRIMARY KEY NOT NULL,
	`ctg_id` text NOT NULL,
	`ctg_nome` text NOT NULL,
	`ligado_por` text NOT NULL,
	`ligado_em` text NOT NULL,
	`lacadores_autorizado_por` text,
	`lacadores_autorizado_em` text,
	`lacadores_pedido_em` text,
	`lacadores_tentado_em` text,
	`lacadores_em` text,
	`lacadores_total` integer DEFAULT 0 NOT NULL,
	`lacadores_sem_cpf` integer DEFAULT 0 NOT NULL,
	`lacadores_falha` text,
	FOREIGN KEY (`tenant_id`) REFERENCES `tenants`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`ligado_por`) REFERENCES `usuarios`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`lacadores_autorizado_por`) REFERENCES `usuarios`(`id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "ck_ligacoes_gestaoctg_autorizacao" CHECK((lacadores_autorizado_por IS NULL) = (lacadores_autorizado_em IS NULL) AND (lacadores_autorizado_em IS NULL) = (lacadores_pedido_em IS NULL)),
	CONSTRAINT "ck_ligacoes_gestaoctg_sem_autorizacao" CHECK(lacadores_autorizado_em IS NOT NULL OR (lacadores_tentado_em IS NULL AND lacadores_em IS NULL AND lacadores_total = 0 AND lacadores_sem_cpf = 0 AND lacadores_falha IS NULL)),
	CONSTRAINT "ck_ligacoes_gestaoctg_contagem" CHECK(lacadores_total >= 0 AND lacadores_sem_cpf >= 0)
);
--> statement-breakpoint
CREATE UNIQUE INDEX `uq_ligacoes_gestaoctg_ctg` ON `ligacoes_gestaoctg` (`ctg_id`);
--> statement-breakpoint
-- Quem liga e a administracao; quem libera os lacadores e o patrao do proprio CTG.
CREATE TRIGGER trg_ligacoes_gestaoctg_insert BEFORE INSERT ON ligacoes_gestaoctg
WHEN EXISTS (SELECT 1 FROM ligacoes_gestaoctg l WHERE l.tenant_id = NEW.tenant_id OR l.ctg_id = NEW.ctg_id)
  OR EXISTS (SELECT 1 FROM tenants t WHERE t.id = NEW.tenant_id AND t.slug = 'plataforma')
  OR NOT EXISTS (SELECT 1 FROM usuarios u WHERE u.id = NEW.ligado_por AND u.role = 'SUPER_ADMIN')
  OR NEW.lacadores_autorizado_em IS NOT NULL
BEGIN SELECT RAISE(ABORT, 'Ligacao com o GestaoCTG invalida ou repetida'); END;
--> statement-breakpoint
CREATE TRIGGER trg_ligacoes_gestaoctg_update BEFORE UPDATE ON ligacoes_gestaoctg
WHEN NEW.tenant_id IS NOT OLD.tenant_id OR NEW.ctg_id IS NOT OLD.ctg_id OR NEW.ligado_por IS NOT OLD.ligado_por OR NEW.ligado_em IS NOT OLD.ligado_em
  OR (NEW.lacadores_autorizado_por IS NOT OLD.lacadores_autorizado_por AND NEW.lacadores_autorizado_por IS NOT NULL
    AND NOT EXISTS (SELECT 1 FROM usuarios u WHERE u.id = NEW.lacadores_autorizado_por AND u.tenant_id = NEW.tenant_id AND u.role = 'PATRAO'))
  OR (NEW.lacadores_autorizado_em IS NULL AND EXISTS (SELECT 1 FROM lacadores_entidade p WHERE p.tenant_id = NEW.tenant_id))
BEGIN SELECT RAISE(ABORT, 'Ligacao com o GestaoCTG: mudanca nao permitida'); END;
--> statement-breakpoint
-- Sem ligacao nao pode sobrar copia do quadro social.
CREATE TRIGGER trg_ligacoes_gestaoctg_exclusao BEFORE DELETE ON ligacoes_gestaoctg
WHEN EXISTS (SELECT 1 FROM lacadores_entidade p WHERE p.tenant_id = OLD.tenant_id)
BEGIN SELECT RAISE(ABORT, 'Retire a copia dos lacadores antes de desligar'); END;
