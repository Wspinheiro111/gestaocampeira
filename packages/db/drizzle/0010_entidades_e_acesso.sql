CREATE TABLE `auditoria_entidades` (
	`id` text PRIMARY KEY NOT NULL,
	`tenant_id` text NOT NULL,
	`origem` text NOT NULL,
	`usuario_id` text,
	`entidade_alvo` text NOT NULL,
	`registro_id` text NOT NULL,
	`acao` text NOT NULL,
	`valor_anterior_json` text,
	`valor_novo_json` text,
	`motivo` text NOT NULL,
	`created_at` text NOT NULL,
	FOREIGN KEY (`tenant_id`) REFERENCES `tenants`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`usuario_id`) REFERENCES `usuarios`(`id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "ck_auditoria_entidades_origem" CHECK(origem IN ('ADMINISTRACAO', 'ENTIDADE', 'PROPRIA_PESSOA', 'COMANDO', 'PROVEDOR')),
	CONSTRAINT "ck_auditoria_entidades_autor" CHECK((origem IN ('ADMINISTRACAO', 'ENTIDADE')) = (usuario_id IS NOT NULL))
);
--> statement-breakpoint
CREATE INDEX `idx_auditoria_entidades_tenant` ON `auditoria_entidades` (`tenant_id`,`created_at`);--> statement-breakpoint
CREATE TABLE `links_acesso` (
	`id` text PRIMARY KEY NOT NULL,
	`tenant_id` text NOT NULL,
	`usuario_id` text NOT NULL,
	`tipo` text NOT NULL,
	`criado_por` text,
	`expira_em` text NOT NULL,
	`usado_em` text,
	`cancelado_em` text,
	`created_at` text NOT NULL,
	FOREIGN KEY (`tenant_id`) REFERENCES `tenants`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`usuario_id`) REFERENCES `usuarios`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`criado_por`) REFERENCES `usuarios`(`id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "ck_links_acesso_tipo" CHECK(tipo IN ('CONVITE', 'REDEFINIR_SENHA')),
	CONSTRAINT "ck_links_acesso_validade" CHECK(expira_em > created_at),
	CONSTRAINT "ck_links_acesso_desfecho" CHECK(usado_em IS NULL OR cancelado_em IS NULL)
);
--> statement-breakpoint
CREATE INDEX `idx_links_acesso_usuario` ON `links_acesso` (`usuario_id`,`usado_em`);
--> statement-breakpoint
-- A administracao do sistema mora em uma entidade reservada: quem administra nao entra em CTG, e quem e de CTG nao vira administrador.
CREATE TRIGGER trg_usuarios_administracao_insert BEFORE INSERT ON usuarios
WHEN (NEW.role = 'SUPER_ADMIN') <> EXISTS (SELECT 1 FROM tenants t WHERE t.id = NEW.tenant_id AND t.slug = 'plataforma')
BEGIN SELECT RAISE(ABORT, 'Administrador so existe na entidade da plataforma'); END;
--> statement-breakpoint
CREATE TRIGGER trg_usuarios_administracao_update BEFORE UPDATE OF role ON usuarios
WHEN NEW.role IS NOT OLD.role AND 'SUPER_ADMIN' IN (NEW.role, OLD.role)
BEGIN SELECT RAISE(ABORT, 'Perfil de administrador nao muda'); END;
--> statement-breakpoint
CREATE TRIGGER trg_tenants_plataforma BEFORE UPDATE OF slug ON tenants
WHEN NEW.slug IS NOT OLD.slug AND 'plataforma' IN (NEW.slug, OLD.slug)
BEGIN SELECT RAISE(ABORT, 'Identificador reservado a plataforma'); END;
--> statement-breakpoint
CREATE TRIGGER trg_rodeios_fora_da_plataforma BEFORE INSERT ON rodeios
WHEN EXISTS (SELECT 1 FROM tenants t WHERE t.id = NEW.tenant_id AND t.slug = 'plataforma')
BEGIN SELECT RAISE(ABORT, 'A plataforma nao tem rodeio'); END;
--> statement-breakpoint
CREATE TRIGGER trg_links_acesso_insert BEFORE INSERT ON links_acesso
WHEN EXISTS (SELECT 1 FROM links_acesso l WHERE l.id = NEW.id)
  OR NEW.usado_em IS NOT NULL OR NEW.cancelado_em IS NOT NULL
  OR NOT EXISTS (SELECT 1 FROM usuarios u WHERE u.id = NEW.usuario_id AND u.tenant_id = NEW.tenant_id AND u.ativo = 1 AND u.email IS NOT NULL)
  OR (NEW.criado_por IS NOT NULL AND NOT EXISTS (SELECT 1 FROM usuarios u WHERE u.id = NEW.criado_por AND (u.tenant_id = NEW.tenant_id OR u.role = 'SUPER_ADMIN')))
BEGIN SELECT RAISE(ABORT, 'Link de acesso invalido ou de outra entidade'); END;
--> statement-breakpoint
-- O link so anda para a frente: aberto, e depois usado dentro do prazo ou cancelado, uma vez.
CREATE TRIGGER trg_links_acesso_update BEFORE UPDATE ON links_acesso
WHEN NEW.id IS NOT OLD.id OR NEW.tenant_id IS NOT OLD.tenant_id OR NEW.usuario_id IS NOT OLD.usuario_id OR NEW.tipo IS NOT OLD.tipo
  OR NEW.criado_por IS NOT OLD.criado_por OR NEW.expira_em IS NOT OLD.expira_em OR NEW.created_at IS NOT OLD.created_at
  OR OLD.usado_em IS NOT NULL OR OLD.cancelado_em IS NOT NULL OR NEW.usado_em > OLD.expira_em
BEGIN SELECT RAISE(ABORT, 'Link de acesso ja encerrado ou vencido'); END;
--> statement-breakpoint
CREATE TRIGGER trg_links_acesso_sem_exclusao BEFORE DELETE ON links_acesso
BEGIN SELECT RAISE(ABORT, 'Registro protegido: exclusao fisica proibida'); END;
--> statement-breakpoint
CREATE TRIGGER trg_auditoria_entidades_insert BEFORE INSERT ON auditoria_entidades
WHEN EXISTS (SELECT 1 FROM auditoria_entidades a WHERE a.id = NEW.id)
  OR (NEW.origem = 'ADMINISTRACAO' AND NOT EXISTS (SELECT 1 FROM usuarios u WHERE u.id = NEW.usuario_id AND u.role = 'SUPER_ADMIN'))
  OR (NEW.origem = 'ENTIDADE' AND NOT EXISTS (SELECT 1 FROM usuarios u WHERE u.id = NEW.usuario_id AND u.tenant_id = NEW.tenant_id))
BEGIN SELECT RAISE(ABORT, 'Auditoria fora da entidade ou repetida'); END;
--> statement-breakpoint
CREATE TRIGGER trg_auditoria_entidades_imutavel BEFORE UPDATE ON auditoria_entidades
BEGIN SELECT RAISE(ABORT, 'Registro imutavel'); END;
--> statement-breakpoint
CREATE TRIGGER trg_auditoria_entidades_sem_exclusao BEFORE DELETE ON auditoria_entidades
BEGIN SELECT RAISE(ABORT, 'Registro protegido: exclusao fisica proibida'); END;
