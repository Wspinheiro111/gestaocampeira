ALTER TABLE `ligacoes_gestaoctg` ADD `lacadores_menores` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE `ligacoes_gestaoctg` ADD `lacadores_recusado_em` text;--> statement-breakpoint
-- O mesmo gatilho de antes, agora com a recusa do GestaoCTG: sem a autorizacao de la, nao sobra copia nem contagem aqui.
DROP TRIGGER trg_ligacoes_gestaoctg_update;
--> statement-breakpoint
CREATE TRIGGER trg_ligacoes_gestaoctg_update BEFORE UPDATE ON ligacoes_gestaoctg
WHEN NEW.tenant_id IS NOT OLD.tenant_id OR NEW.ctg_id IS NOT OLD.ctg_id OR NEW.ligado_por IS NOT OLD.ligado_por OR NEW.ligado_em IS NOT OLD.ligado_em
  OR (NEW.lacadores_autorizado_por IS NOT OLD.lacadores_autorizado_por AND NEW.lacadores_autorizado_por IS NOT NULL
    AND NOT EXISTS (SELECT 1 FROM usuarios u WHERE u.id = NEW.lacadores_autorizado_por AND u.tenant_id = NEW.tenant_id AND u.role = 'PATRAO'))
  OR ((NEW.lacadores_autorizado_em IS NULL OR NEW.lacadores_recusado_em IS NOT NULL) AND EXISTS (SELECT 1 FROM lacadores_entidade p WHERE p.tenant_id = NEW.tenant_id))
  OR NEW.lacadores_menores < 0
  OR (NEW.lacadores_autorizado_em IS NULL AND (NEW.lacadores_recusado_em IS NOT NULL OR NEW.lacadores_menores <> 0))
  OR (NEW.lacadores_recusado_em IS NOT NULL AND (NEW.lacadores_em IS NOT NULL OR NEW.lacadores_total <> 0 OR NEW.lacadores_sem_cpf <> 0 OR NEW.lacadores_menores <> 0))
BEGIN SELECT RAISE(ABORT, 'Ligacao com o GestaoCTG: mudanca nao permitida'); END;
--> statement-breakpoint
CREATE TRIGGER trg_lacadores_entidade_insert BEFORE INSERT ON lacadores_entidade
WHEN EXISTS (SELECT 1 FROM ligacoes_gestaoctg l WHERE l.tenant_id = NEW.tenant_id AND l.lacadores_recusado_em IS NOT NULL)
BEGIN SELECT RAISE(ABORT, 'Sem autorizacao no GestaoCTG nao se guarda copia dos lacadores'); END;
