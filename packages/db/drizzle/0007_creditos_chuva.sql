ALTER TABLE `creditos_competidores` ADD `inscricao_origem_id` text;--> statement-breakpoint
ALTER TABLE `creditos_competidores` ADD `credito_origem_id` text;--> statement-breakpoint
ALTER TABLE `creditos_competidores` ADD `reservado_rodeio_id` text REFERENCES rodeios(id);--> statement-breakpoint
CREATE UNIQUE INDEX `uq_creditos_inscricao_competidor` ON `creditos_competidores` (`inscricao_origem_id`,`competidor_id`) WHERE credito_origem_id IS NULL;--> statement-breakpoint
CREATE UNIQUE INDEX `uq_creditos_saldo` ON `creditos_competidores` (`credito_origem_id`);--> statement-breakpoint
CREATE INDEX `idx_creditos_competidor` ON `creditos_competidores` (`tenant_id`,`competidor_id`,`utilizado`);--> statement-breakpoint
CREATE INDEX `idx_audit_logs_registro` ON `audit_logs` (`registro_id`,`acao`);--> statement-breakpoint
-- O crédito é dinheiro que a entidade deve ao competidor. Só duas coisas mudam nele: a reserva para um rodeio e o uso, uma vez.
CREATE TRIGGER trg_credito_identidade_imutavel BEFORE UPDATE ON creditos_competidores
WHEN NEW.id IS NOT OLD.id OR NEW.tenant_id IS NOT OLD.tenant_id OR NEW.competidor_id IS NOT OLD.competidor_id OR NEW.rodeio_origem_id IS NOT OLD.rodeio_origem_id
  OR NEW.valor_centavos IS NOT OLD.valor_centavos OR NEW.motivo IS NOT OLD.motivo OR NEW.created_at IS NOT OLD.created_at
  OR NEW.inscricao_origem_id IS NOT OLD.inscricao_origem_id OR NEW.credito_origem_id IS NOT OLD.credito_origem_id
  OR (OLD.utilizado = 1 AND NEW.reservado_rodeio_id IS NOT OLD.reservado_rodeio_id)
BEGIN SELECT RAISE(ABORT, 'Credito imutavel: registre um novo credito'); END;
--> statement-breakpoint
CREATE TRIGGER trg_credito_sem_exclusao BEFORE DELETE ON creditos_competidores
BEGIN SELECT RAISE(ABORT, 'Registro protegido: exclusao fisica proibida'); END;
--> statement-breakpoint
CREATE TRIGGER trg_credito_sem_substituicao BEFORE INSERT ON creditos_competidores
WHEN EXISTS (SELECT 1 FROM creditos_competidores c WHERE c.id = NEW.id
  OR (NEW.credito_origem_id IS NULL AND c.credito_origem_id IS NULL AND c.inscricao_origem_id = NEW.inscricao_origem_id AND c.competidor_id = NEW.competidor_id)
  OR c.credito_origem_id = NEW.credito_origem_id)
BEGIN SELECT RAISE(ABORT, 'Credito ja registrado'); END;
--> statement-breakpoint
-- A reserva impede que dois Hubs da mesma entidade gastem o mesmo crédito sem internet. Passar de um rodeio a outro exige liberar antes.
CREATE TRIGGER trg_credito_reserva_insert BEFORE INSERT ON creditos_competidores
WHEN NEW.reservado_rodeio_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM rodeios r WHERE r.id = NEW.reservado_rodeio_id AND r.tenant_id = NEW.tenant_id)
BEGIN SELECT RAISE(ABORT, 'Reserva de credito fora da entidade'); END;
--> statement-breakpoint
CREATE TRIGGER trg_credito_reserva_update BEFORE UPDATE ON creditos_competidores
WHEN (NEW.reservado_rodeio_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM rodeios r WHERE r.id = NEW.reservado_rodeio_id AND r.tenant_id = NEW.tenant_id))
  OR (OLD.reservado_rodeio_id IS NOT NULL AND NEW.reservado_rodeio_id IS NOT NULL AND NEW.reservado_rodeio_id IS NOT OLD.reservado_rodeio_id)
  OR (NEW.utilizado = 1 AND NEW.reservado_rodeio_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM inscricoes i WHERE i.id = NEW.utilizado_inscricao_id AND i.rodeio_id = NEW.reservado_rodeio_id))
BEGIN SELECT RAISE(ABORT, 'Credito reservado para outro rodeio'); END;
--> statement-breakpoint
-- Quando a inscrição de origem está neste banco, o crédito precisa bater com ela e com a autorização por PIN.
CREATE TRIGGER trg_credito_origem_coerente BEFORE INSERT ON creditos_competidores
WHEN (NEW.inscricao_origem_id IS NOT NULL AND NEW.credito_origem_id IS NOT NULL)
  OR EXISTS (SELECT 1 FROM inscricoes i WHERE i.id = NEW.inscricao_origem_id AND (
    i.tenant_id <> NEW.tenant_id OR i.rodeio_id <> NEW.rodeio_origem_id OR i.status_pagamento <> 'CONVERTIDO_CREDITO'
    OR NOT EXISTS (SELECT 1 FROM inscricao_membros im WHERE im.inscricao_id = i.id AND im.competidor_id = NEW.competidor_id)
    OR NOT EXISTS (SELECT 1 FROM audit_logs a WHERE a.tenant_id = NEW.tenant_id AND a.rodeio_id = NEW.rodeio_origem_id AND a.entidade_alvo = 'rodeios' AND a.registro_id = NEW.rodeio_origem_id
      AND a.acao = 'CONVERTER_CREDITOS' AND a.pin_verificado = 1 AND a.created_at = NEW.created_at AND length(trim(a.motivo)) > 0)))
  OR EXISTS (SELECT 1 FROM creditos_competidores c WHERE c.id = NEW.credito_origem_id AND (
    c.utilizado <> 1 OR c.tenant_id <> NEW.tenant_id OR c.competidor_id <> NEW.competidor_id OR c.rodeio_origem_id <> NEW.rodeio_origem_id OR NEW.valor_centavos >= c.valor_centavos))
BEGIN SELECT RAISE(ABORT, 'Credito diverge da inscricao, do credito ou da autorizacao de origem'); END;
--> statement-breakpoint
CREATE TRIGGER trg_inscricao_convertida_definitiva BEFORE UPDATE ON inscricoes
WHEN OLD.status_pagamento = 'CONVERTIDO_CREDITO' AND (NEW.status_pagamento IS NOT OLD.status_pagamento OR NEW.valor_pago_centavos IS NOT OLD.valor_pago_centavos)
BEGIN SELECT RAISE(ABORT, 'Inscricao convertida em credito nao muda de situacao'); END;
