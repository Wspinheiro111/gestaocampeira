CREATE UNIQUE INDEX `uq_premiacao_inscricao` ON `premiacoes_homologadas` (`inscricao_id`);
--> statement-breakpoint
-- A mesma proteção vale para o acordo de racha, com a evidência própria dele e as premiações já gravadas na mesma transação.
DROP TRIGGER trg_volta_homologada_exige_evidencia;
--> statement-breakpoint
CREATE TRIGGER trg_volta_homologada_exige_evidencia BEFORE UPDATE ON voltas_baterias
WHEN NEW.status = 'HOMOLOGADA' AND OLD.status <> 'HOMOLOGADA' AND (
  NEW.homologada_por IS NULL OR NEW.homologada_por_pin_em IS NULL OR NOT EXISTS (
    SELECT 1 FROM homologacao_pin p
    JOIN audit_logs a ON a.id = p.audit_log_id
    JOIN modalidades m ON m.id = NEW.modalidade_id AND m.tenant_id = NEW.tenant_id
    WHERE p.tenant_id = NEW.tenant_id AND p.rodeio_id = m.rodeio_id AND p.volta_id = NEW.id
      AND p.usuario_id = NEW.homologada_por AND p.verificado_em = NEW.homologada_por_pin_em
      AND p.acao = CASE NEW.encerrado_por_acordo_racha WHEN 1 THEN 'ACORDO_RACHA' ELSE 'HOMOLOGAR_VOLTA' END
      AND a.tenant_id = NEW.tenant_id AND a.rodeio_id = m.rodeio_id AND a.usuario_id = NEW.homologada_por
      AND a.entidade_alvo = 'voltas_baterias' AND a.registro_id = NEW.id AND a.acao = p.acao
      AND a.pin_verificado = 1 AND a.created_at = NEW.homologada_por_pin_em AND length(trim(a.motivo)) > 0
  )
)
BEGIN SELECT RAISE(ABORT, 'Homologacao exige evidencia de PIN e auditoria'); END;
--> statement-breakpoint
CREATE TRIGGER trg_volta_racha_exige_premiacao BEFORE UPDATE ON voltas_baterias
WHEN NEW.encerrado_por_acordo_racha = 1 AND (NEW.status <> 'HOMOLOGADA' OR NEW.fase NOT IN ('FORCA_FINAL', 'MATA_MATA') OR (
  SELECT count(*) FROM premiacoes_homologadas p WHERE p.modalidade_id = NEW.modalidade_id AND p.tenant_id = NEW.tenant_id AND p.forca IS NEW.forca
    AND p.por_acordo_racha = 1 AND p.homologado_por = NEW.homologada_por AND p.homologado_por_pin_em = NEW.homologada_por_pin_em
) < 2)
BEGIN SELECT RAISE(ABORT, 'Acordo de racha exige rodada final e premiacoes homologadas'); END;
--> statement-breakpoint
CREATE TRIGGER trg_volta_racha_no_insert BEFORE INSERT ON voltas_baterias WHEN NEW.encerrado_por_acordo_racha = 1
BEGIN SELECT RAISE(ABORT, 'Acordo de racha exige rodada final e premiacoes homologadas'); END;
--> statement-breakpoint
CREATE TRIGGER trg_premiacao_exige_evidencia BEFORE INSERT ON premiacoes_homologadas
WHEN NEW.recibo_codigo IS NULL OR NEW.colocacao < 1 OR NEW.valor_premio_centavos < NEW.por_acordo_racha OR NEW.pago <> 0 OR NEW.pago_em IS NOT NULL
  OR NOT EXISTS (
    SELECT 1 FROM audit_logs a WHERE a.tenant_id = NEW.tenant_id AND a.rodeio_id = NEW.rodeio_id AND a.usuario_id = NEW.homologado_por
      AND a.entidade_alvo = 'voltas_baterias' AND a.acao = CASE NEW.por_acordo_racha WHEN 1 THEN 'ACORDO_RACHA' ELSE 'HOMOLOGAR_PREMIACAO' END
      AND a.pin_verificado = 1 AND a.created_at = NEW.homologado_por_pin_em AND length(trim(a.motivo)) > 0
  )
BEGIN SELECT RAISE(ABORT, 'Premiacao exige evidencia de PIN e auditoria'); END;
--> statement-breakpoint
CREATE TRIGGER trg_premiacao_sem_substituicao BEFORE INSERT ON premiacoes_homologadas
WHEN EXISTS (SELECT 1 FROM premiacoes_homologadas p WHERE p.id = NEW.id OR p.inscricao_id = NEW.inscricao_id OR p.recibo_codigo = NEW.recibo_codigo)
BEGIN SELECT RAISE(ABORT, 'Premiacao ja registrada'); END;
--> statement-breakpoint
-- Depois de assinada, a única mudança possível é registrar o pagamento, uma vez.
CREATE TRIGGER trg_premiacao_imutavel BEFORE UPDATE ON premiacoes_homologadas
WHEN OLD.pago = 1 OR NEW.pago <> 1 OR NEW.pago_em IS NULL OR NEW.id IS NOT OLD.id OR NEW.tenant_id IS NOT OLD.tenant_id OR NEW.rodeio_id IS NOT OLD.rodeio_id
  OR NEW.modalidade_id IS NOT OLD.modalidade_id OR NEW.forca IS NOT OLD.forca OR NEW.inscricao_id IS NOT OLD.inscricao_id OR NEW.colocacao IS NOT OLD.colocacao
  OR NEW.por_acordo_racha IS NOT OLD.por_acordo_racha OR NEW.valor_premio_centavos IS NOT OLD.valor_premio_centavos OR NEW.homologado_por IS NOT OLD.homologado_por
  OR NEW.homologado_por_pin_em IS NOT OLD.homologado_por_pin_em OR NEW.recibo_codigo IS NOT OLD.recibo_codigo OR NEW.created_at IS NOT OLD.created_at
BEGIN SELECT RAISE(ABORT, 'Premiacao homologada e imutavel'); END;
--> statement-breakpoint
CREATE TRIGGER trg_premiacao_sem_exclusao BEFORE DELETE ON premiacoes_homologadas
BEGIN SELECT RAISE(ABORT, 'Registro protegido: exclusao fisica proibida'); END;
