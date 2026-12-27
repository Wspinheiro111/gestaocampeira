ALTER TABLE `cobrancas_online` ADD `forma` text DEFAULT 'UNICA' NOT NULL;--> statement-breakpoint
ALTER TABLE `modalidades` ADD `lotes_json` text;--> statement-breakpoint
ALTER TABLE `rodeios` ADD `pix_dividido` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE `rodeios` ADD `pix_parcelas_max` integer DEFAULT 1 NOT NULL;--> statement-breakpoint
ALTER TABLE `rodeios` ADD `cartao_parcelas_max` integer DEFAULT 1 NOT NULL;--> statement-breakpoint
ALTER TABLE `transacoes_financeiras` ADD `parcela_numero` integer;--> statement-breakpoint
ALTER TABLE `transacoes_financeiras` ADD `parcela_total` integer;--> statement-breakpoint
ALTER TABLE `transacoes_financeiras` ADD `disponivel_em` text;--> statement-breakpoint
CREATE TRIGGER trg_rodeios_facilidades_insert BEFORE INSERT ON rodeios
WHEN NEW.pix_dividido NOT IN (0, 1) OR typeof(NEW.pix_parcelas_max) <> 'integer' OR NEW.pix_parcelas_max NOT BETWEEN 1 AND 6 OR typeof(NEW.cartao_parcelas_max) <> 'integer' OR NEW.cartao_parcelas_max NOT BETWEEN 1 AND 6
BEGIN SELECT RAISE(ABORT, 'Pagamento facilitado: valor fora da faixa'); END;
--> statement-breakpoint
CREATE TRIGGER trg_rodeios_facilidades_update BEFORE UPDATE OF pix_dividido, pix_parcelas_max, cartao_parcelas_max ON rodeios
WHEN NEW.pix_dividido NOT IN (0, 1) OR typeof(NEW.pix_parcelas_max) <> 'integer' OR NEW.pix_parcelas_max NOT BETWEEN 1 AND 6 OR typeof(NEW.cartao_parcelas_max) <> 'integer' OR NEW.cartao_parcelas_max NOT BETWEEN 1 AND 6
BEGIN SELECT RAISE(ABORT, 'Pagamento facilitado: valor fora da faixa'); END;
--> statement-breakpoint
CREATE TRIGGER trg_modalidades_lotes_insert BEFORE INSERT ON modalidades
WHEN NEW.lotes_json IS NOT NULL AND CASE WHEN json_valid(NEW.lotes_json) THEN json_type(NEW.lotes_json) <> 'array' ELSE 1 END
BEGIN SELECT RAISE(ABORT, 'Lotes de preco invalidos'); END;
--> statement-breakpoint
CREATE TRIGGER trg_modalidades_lotes_update BEFORE UPDATE OF lotes_json ON modalidades
WHEN NEW.lotes_json IS NOT NULL AND CASE WHEN json_valid(NEW.lotes_json) THEN json_type(NEW.lotes_json) <> 'array' ELSE 1 END
BEGIN SELECT RAISE(ABORT, 'Lotes de preco invalidos'); END;
--> statement-breakpoint
-- Parte de inscricao: so pela internet, numerada de 1 ao total, sem numero repetido e com o mesmo total nas irmas.
CREATE TRIGGER trg_transacoes_financeiras_parcela_insert BEFORE INSERT ON transacoes_financeiras
WHEN (NEW.parcela_numero IS NULL) <> (NEW.parcela_total IS NULL)
  OR (NEW.parcela_total IS NOT NULL AND (typeof(NEW.parcela_total) <> 'integer' OR typeof(NEW.parcela_numero) <> 'integer' OR NEW.parcela_total NOT BETWEEN 2 AND 10 OR NEW.parcela_numero NOT BETWEEN 1 AND NEW.parcela_total
    OR NEW.origem <> 'ONLINE' OR NEW.tipo <> 'INSCRICAO' OR NEW.inscricao_id IS NULL
    OR EXISTS (SELECT 1 FROM transacoes_financeiras t WHERE t.inscricao_id = NEW.inscricao_id AND t.id <> NEW.id AND t.origem = 'ONLINE' AND t.tipo = 'INSCRICAO' AND (t.parcela_numero IS NEW.parcela_numero OR t.parcela_total IS NOT NEW.parcela_total))))
  OR (NEW.parcela_total IS NULL AND NEW.origem = 'ONLINE' AND NEW.tipo = 'INSCRICAO' AND EXISTS (SELECT 1 FROM transacoes_financeiras t WHERE t.inscricao_id = NEW.inscricao_id AND t.id <> NEW.id AND t.parcela_total IS NOT NULL))
  OR (NEW.disponivel_em IS NOT NULL AND NEW.origem <> 'ONLINE')
BEGIN SELECT RAISE(ABORT, 'Parte do pagamento invalida ou repetida'); END;
--> statement-breakpoint
CREATE TRIGGER trg_transacoes_financeiras_parcela_update BEFORE UPDATE ON transacoes_financeiras
WHEN NEW.parcela_numero IS NOT OLD.parcela_numero OR NEW.parcela_total IS NOT OLD.parcela_total
  OR (OLD.disponivel_em IS NOT NULL AND NEW.disponivel_em IS NOT OLD.disponivel_em) OR (NEW.disponivel_em IS NOT NULL AND NEW.origem <> 'ONLINE')
BEGIN SELECT RAISE(ABORT, 'Lancamento financeiro imutavel: registre um estorno'); END;
--> statement-breakpoint
CREATE TRIGGER trg_cobrancas_online_forma_insert BEFORE INSERT ON cobrancas_online
WHEN NEW.forma NOT IN ('UNICA', 'PIX_DIVIDIDO', 'PIX_PARCELADO', 'CARTAO_PARCELADO')
BEGIN SELECT RAISE(ABORT, 'Forma de pagamento desconhecida'); END;
--> statement-breakpoint
CREATE TRIGGER trg_cobrancas_online_forma_update BEFORE UPDATE ON cobrancas_online
WHEN NEW.forma IS NOT OLD.forma
BEGIN SELECT RAISE(ABORT, 'Cobranca online: a forma nao muda'); END;
