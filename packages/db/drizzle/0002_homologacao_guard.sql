-- A homologação é assinada antes da mudança de status, na mesma transação.
CREATE TRIGGER trg_volta_homologada_exige_evidencia BEFORE UPDATE ON voltas_baterias
WHEN NEW.status = 'HOMOLOGADA' AND OLD.status <> 'HOMOLOGADA' AND (
  NEW.homologada_por IS NULL OR NEW.homologada_por_pin_em IS NULL OR NOT EXISTS (
    SELECT 1 FROM homologacao_pin p
    JOIN audit_logs a ON a.id = p.audit_log_id
    JOIN modalidades m ON m.id = NEW.modalidade_id AND m.tenant_id = NEW.tenant_id
    WHERE p.tenant_id = NEW.tenant_id AND p.rodeio_id = m.rodeio_id AND p.volta_id = NEW.id
      AND p.usuario_id = NEW.homologada_por AND p.verificado_em = NEW.homologada_por_pin_em AND p.acao = 'HOMOLOGAR_VOLTA'
      AND a.tenant_id = NEW.tenant_id AND a.rodeio_id = m.rodeio_id AND a.usuario_id = NEW.homologada_por
      AND a.entidade_alvo = 'voltas_baterias' AND a.registro_id = NEW.id AND a.acao = 'HOMOLOGAR_VOLTA'
      AND a.pin_verificado = 1 AND a.created_at = NEW.homologada_por_pin_em AND length(trim(a.motivo)) > 0
  )
)
BEGIN SELECT RAISE(ABORT, 'Homologacao exige evidencia de PIN e auditoria'); END;
--> statement-breakpoint
CREATE TRIGGER trg_volta_homologada_imutavel BEFORE UPDATE ON voltas_baterias
WHEN OLD.status = 'HOMOLOGADA'
BEGIN SELECT RAISE(ABORT, 'Volta homologada e imutavel'); END;
--> statement-breakpoint
CREATE TRIGGER trg_volta_homologada_no_delete BEFORE DELETE ON voltas_baterias
WHEN OLD.status = 'HOMOLOGADA' OR EXISTS (SELECT 1 FROM julgamentos WHERE volta_id = OLD.id)
BEGIN SELECT RAISE(ABORT, 'Volta homologada ou com julgamento nao pode ser excluida'); END;
--> statement-breakpoint
CREATE TRIGGER trg_volta_homologada_no_insert BEFORE INSERT ON voltas_baterias
WHEN NEW.status = 'HOMOLOGADA' OR EXISTS (SELECT 1 FROM voltas_baterias WHERE id = NEW.id)
BEGIN SELECT RAISE(ABORT, 'Volta homologada exige assinatura e volta existente nao pode ser substituida'); END;
