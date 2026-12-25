"""Independent SQL smoke tests. Not a substitute for LibSQL/Drizzle/seed or typecheck."""
import sqlite3
import sys
import tempfile
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
SQL = Path(sys.argv[1]) if len(sys.argv) > 1 else ROOT / 'packages/db/drizzle/0000_initial.sql'
NOW = '2026-12-04T00:00:00.000Z'

def uid(n):
    return f'018f7f11-0000-7000-8000-{n:012x}'

def run():
    passed = 0
    with tempfile.TemporaryDirectory() as directory:
        db = sqlite3.connect(Path(directory)/'check.db')
        db.execute('PRAGMA journal_mode=WAL')
        db.execute('PRAGMA synchronous=FULL')
        db.execute('PRAGMA foreign_keys=ON')
        db.execute('PRAGMA busy_timeout=5000')
        db.execute('PRAGMA recursive_triggers=ON')
        def ok(label, condition):
            nonlocal passed
            assert condition, label
            passed += 1
            print('PASS', label)
        def fail(label, statement, params=()):
            nonlocal passed
            try:
                db.execute(statement, params)
            except sqlite3.IntegrityError as exc:
                passed += 1
                print('PASS', label, '|', exc)
            else:
                raise AssertionError(f'Operação deveria falhar: {label}')
        statements = [s.strip() for s in SQL.read_text().split('--> statement-breakpoint') if s.strip()]
        with db:
            for statement in statements:
                db.execute(statement)
        print('SQLite', sqlite3.sqlite_version, '|', len(statements), 'instruções da migration aplicadas')
        ok('WAL, FULL, FK, busy_timeout e recursive_triggers', [db.execute(f'PRAGMA {k}').fetchone()[0] for k in ('journal_mode','synchronous','foreign_keys','busy_timeout','recursive_triggers')] == ['wal',2,1,5000,1])
        total_tabelas = 25 + sum(f'CREATE TABLE `{nome}`' in SQL.read_text() for nome in (
            'hub_authorities', 'preflight_impressoes', 'cobrancas_online', 'competidores_vinculos_hub', 'webhooks_gateway', 'entradas_hub', 'entradas_hub_cursores', 'impressoes', 'hub_cargas', 'hub_eventos', 'hub_substituicoes', 'links_acesso', 'auditoria_entidades', 'ligacoes_gestaoctg', 'lacadores_entidade'))
        ok(f'{total_tabelas} tabelas de domínio', db.execute("SELECT count(*) FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").fetchone()[0] == total_tabelas)
        ok('2 views sem duplicação de armazenamento', db.execute("SELECT count(*) FROM sqlite_master WHERE type='view' AND name IN ('prefila_balcao','sync_outbox')").fetchone()[0] == 2)
        for n in (1,2):
            db.execute('INSERT INTO tenants (id,nome_entidade,slug,cidade,uf,created_at,updated_at) VALUES (?,?,?,?,?,?,?)', (uid(n),'Teste',f'teste-{n}','Santo Ângelo','RS',NOW,NOW))
        fail('moeda fracionária rejeitada', 'UPDATE tenants SET piso_minimo_rodeio_centavos=1.5 WHERE id=?',(uid(1),))
        db.execute('INSERT INTO usuarios (id,tenant_id,nome,role,created_at) VALUES (?,?,?,?,?)',(uid(3),uid(1),'Diretor','DIRETOR_CAMPEIRO',NOW))
        db.execute('INSERT INTO rodeios (id,tenant_id,nome,slug,local_parque,cidade,uf,data_inicio,data_fim,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)',(uid(4),uid(1),'Teste','rodeio','Parque','Santo Ângelo','RS','2026-12-14','2026-12-16',NOW,NOW))
        cancha_sql='INSERT INTO canchas (id,tenant_id,rodeio_id,nome,codigo,created_at) VALUES (?,?,?,?,?,?)'
        db.execute(cancha_sql,(uid(5),uid(1),uid(4),'Cancha','C1',NOW))
        fail('cancha de outro tenant rejeitada',cancha_sql,(uid(6),uid(2),uid(4),'Cancha','C2',NOW))
        db.execute('INSERT INTO modalidades (id,tenant_id,rodeio_id,cancha_padrao_id,nome,tipo_motor,config_regras_json,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?)',(uid(7),uid(1),uid(4),uid(5),'Individual','TIRO_DE_LACO','{}',NOW,NOW))
        for n,birth in [(8,'2000-01-01'),(9,'2016-01-01')]:
            db.execute('INSERT INTO competidores (id,cpf,nome,data_nascimento,created_at,updated_at) VALUES (?,?,?,?,?,?)',(uid(n),f'0000000000{n}','Teste',birth,NOW,NOW))
        inscription_sql='INSERT INTO inscricoes (id,client_mutation_id,tenant_id,rodeio_id,modalidade_id,codigo_formacao,valor_devido_centavos,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?)'
        db.execute(inscription_sql,(uid(10),uid(11),uid(1),uid(4),uid(7),'ON-0001',1000,NOW,NOW))
        fail('idempotência: UUID repetido',inscription_sql,(uid(12),uid(11),uid(1),uid(4),uid(7),'ON-0002',1000,NOW,NOW))
        fail('UUIDv4 rejeitado',inscription_sql,(uid(12),uid(13).replace('7000','4000'),uid(1),uid(4),uid(7),'ON-0002',1000,NOW,NOW))
        member_sql='INSERT INTO inscricao_membros (id,inscricao_id,competidor_id,ordem_na_equipe) VALUES (?,?,?,?)'
        db.execute(member_sql,(uid(14),uid(10),uid(8),1))
        fail('menor sem consentimento bloqueado no vínculo',member_sql,(uid(15),uid(10),uid(9),2))
        db.execute('UPDATE competidores SET responsavel_legal_nome=?, responsavel_legal_cpf=?, consentimento_lgpd_em=?, consentimento_lgpd_versao=? WHERE id=?',('Responsável de teste','11144477735',NOW,'1',uid(9)))
        db.execute(member_sql,(uid(15),uid(10),uid(9),2))
        ok('menor com campos de consentimento aceito',db.execute('SELECT count(*) FROM inscricao_membros').fetchone()[0]==2)
        db.execute('INSERT INTO voltas_baterias (id,tenant_id,modalidade_id,cancha_id,numero_volta,created_at) VALUES (?,?,?,?,?,?)',(uid(16),uid(1),uid(7),uid(5),1,NOW))
        judging_sql='INSERT INTO julgamentos (id,client_mutation_id,tenant_id,rodeio_id,cancha_id,volta_id,inscricao_id,competidor_id,resultado_binario,device_id,occurred_at,created_at,is_superseded,conflict_review_required) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)'
        base=(uid(1),uid(4),uid(5),uid(16),uid(10),uid(8),'POSITIVA','tablet',NOW,NOW)
        db.execute(judging_sql,(uid(17),uid(18),*base,0,0))
        fail('duas armadas ativas para mesma tentativa',judging_sql,(uid(19),uid(20),*base,0,0))
        db.execute(judging_sql,(uid(19),uid(20),*base,1,1))
        ok('conflito preservado sem duplicar tentativa ativa',db.execute('SELECT count(*) FROM julgamentos WHERE is_superseded=0').fetchone()[0]==1)
        fail('resultado original imutável','UPDATE julgamentos SET resultado_binario=\'NEGATIVA\' WHERE id=?',(uid(17),))
        fail('julgamento substituído não reativa','UPDATE julgamentos SET is_superseded=0 WHERE id=?',(uid(19),))
        fail('julgamento sem exclusão física','DELETE FROM julgamentos WHERE id=?',(uid(17),))
        fail('inscrição sem exclusão física','DELETE FROM inscricoes WHERE id=?',(uid(10),))
        audit_sql='INSERT INTO audit_logs (id,tenant_id,rodeio_id,entidade_alvo,registro_id,acao,usuario_id,pin_verificado,motivo,created_at) VALUES (?,?,?,?,?,?,?,?,?,?)'
        audit=(uid(21),uid(1),uid(4),'volta',uid(16),'HOMOLOGAR',uid(3),1,'Auditoria de teste',NOW)
        db.execute(audit_sql,audit)
        fail('auditoria sem atualização','UPDATE audit_logs SET motivo=\'Alterado\' WHERE id=?',(uid(21),))
        fail('auditoria sem exclusão','DELETE FROM audit_logs WHERE id=?',(uid(21),))
        fail('auditoria sem REPLACE',audit_sql.replace('INSERT INTO','INSERT OR REPLACE INTO'),audit)
        db.execute('INSERT INTO homologacao_pin (id,client_mutation_id,tenant_id,rodeio_id,volta_id,usuario_id,audit_log_id,acao,verificado_em) VALUES (?,?,?,?,?,?,?,?,?)',(uid(22),uid(23),uid(1),uid(4),uid(16),uid(3),uid(21),'HOMOLOGAR_VOLTA',NOW))
        fail('evidência PIN imutável','UPDATE homologacao_pin SET acao=\'ACORDO_RACHA\' WHERE id=?',(uid(22),))
        # Tests independent of the recursive trigger configuration of a remote server.
        db.commit()
        db.execute('PRAGMA recursive_triggers=OFF')
        fail('auditoria sem REPLACE com recursive_triggers OFF',audit_sql.replace('INSERT INTO','INSERT OR REPLACE INTO'),audit)
        fail('inscricao sem REPLACE por chave alternativa',inscription_sql.replace('INSERT INTO','INSERT OR REPLACE INTO'),(uid(99),uid(98),uid(1),uid(4),uid(7),'ON-0001',1000,NOW,NOW))
        fail('julgamento sem REPLACE por tentativa ativa',judging_sql.replace('INSERT INTO','INSERT OR REPLACE INTO'),(uid(99),uid(98),*base,0,0))
        fail('rodeio nao muda de tenant com descendentes','UPDATE rodeios SET tenant_id=? WHERE id=?',(uid(2),uid(4)))
        fail('usuario nao muda de tenant','UPDATE usuarios SET tenant_id=? WHERE id=?',(uid(2),uid(3)))
        db.execute('INSERT INTO usuarios (id,tenant_id,nome,role,created_at) VALUES (?,?,?,?,?)',(uid(90),uid(2),'Outro diretor','DIRETOR_CAMPEIRO',NOW))
        fail('auditoria com ator de outro tenant',audit_sql,(uid(91),uid(1),uid(4),'volta',uid(16),'HOMOLOGAR',uid(90),1,'Teste',NOW))
        fail('pre-voo com ator de outro tenant','INSERT INTO preflight_checklists (id,tenant_id,rodeio_id,executado_por,executado_em) VALUES (?,?,?,?,?)',(uid(92),uid(1),uid(4),uid(90),NOW))
        fail('pre-voo em tenant incorreto','INSERT INTO preflight_checklists (id,tenant_id,rodeio_id,executado_em) VALUES (?,?,?,?)',(uid(92),uid(2),uid(4),NOW))
        fail('usuario sem REPLACE para trocar tenant','INSERT OR REPLACE INTO usuarios (id,tenant_id,nome,role,created_at) VALUES (?,?,?,?,?)',(uid(3),uid(2),'Ator indevido','DIRETOR_CAMPEIRO',NOW))
        db.execute(inscription_sql,(uid(93),uid(94),uid(1),uid(4),uid(7),'ON-0003',1000,NOW,NOW))
        fail('inscricao sem UPDATE OR REPLACE por codigo','UPDATE OR REPLACE inscricoes SET codigo_formacao=? WHERE id=?',('ON-0001',uid(93)))
        ok('inscricoes originais preservadas',db.execute('SELECT count(*) FROM inscricoes').fetchone()[0]==2)
        ok('auditoria original preservada',db.execute('SELECT motivo FROM audit_logs WHERE id=?',(uid(21),)).fetchone()[0]=='Auditoria de teste')
        # Escopos indiretos e integridade do histórico de cancha.
        db.execute('INSERT INTO rodeios (id,tenant_id,nome,slug,local_parque,cidade,uf,data_inicio,data_fim,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)',(uid(100),uid(2),'Outro rodeio','outro','Parque','Santo Ângelo','RS','2026-12-14','2026-12-16',NOW,NOW))
        db.execute(cancha_sql,(uid(101),uid(2),uid(100),'Outra cancha','C1',NOW))
        fail('ponteiro de cancha rejeita volta alheia','UPDATE canchas SET volta_ativa_id=? WHERE id=?',(uid(16),uid(101)))
        db.execute('UPDATE canchas SET volta_ativa_id=? WHERE id=?',(uid(16),uid(5)))
        ok('ponteiro de cancha aceita a própria volta',db.execute('SELECT volta_ativa_id FROM canchas WHERE id=?',(uid(5),)).fetchone()[0]==uid(16))
        credit_sql='INSERT INTO creditos_competidores (id,tenant_id,competidor_id,rodeio_origem_id,valor_centavos,created_at) VALUES (?,?,?,?,?,?)'
        fail('credito de rodeio de outro tenant rejeitado',credit_sql,(uid(102),uid(2),uid(8),uid(4),1000,NOW))
        db.execute(credit_sql,(uid(102),uid(1),uid(8),uid(4),1000,NOW))
        fail('credito vinculado a inscricao sem o competidor rejeitado','UPDATE creditos_competidores SET utilizado=1,utilizado_inscricao_id=? WHERE id=?',(uid(93),uid(102)))
        db.execute('UPDATE creditos_competidores SET utilizado=1,utilizado_inscricao_id=? WHERE id=?',(uid(10),uid(102)))
        ok('credito vinculado a inscricao do proprio competidor',db.execute('SELECT utilizado FROM creditos_competidores WHERE id=?',(uid(102),)).fetchone()[0]==1)
        fail('integrante com julgamento nao pode ser removido','DELETE FROM inscricao_membros WHERE id=?',(uid(14),))
        fail('integrante com julgamento nao pode ser substituido por REPLACE',member_sql.replace('INSERT INTO','INSERT OR REPLACE INTO'),(uid(14),uid(10),uid(9),1))
        fail('integrante com julgamento nao pode mudar de inscricao','UPDATE inscricao_membros SET inscricao_id=? WHERE id=?',(uid(93),uid(14)))
        fail('supersessao nao aponta para a propria armada','UPDATE julgamentos SET is_superseded=1,superseded_by=? WHERE id=?',(uid(17),uid(17)))
        ok('julgamento original ainda ativo',db.execute('SELECT is_superseded FROM julgamentos WHERE id=?',(uid(17),)).fetchone()[0]==0)
        # O resgate é vinculado à mesma modalidade/rodeio/categoria.
        db.execute('INSERT INTO modalidades (id,tenant_id,rodeio_id,cancha_padrao_id,nome,tipo_motor,config_regras_json,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?)',(uid(103),uid(2),uid(100),uid(101),'Individual','TIRO_DE_LACO','{}',NOW,NOW))
        db.execute(inscription_sql,(uid(104),uid(105),uid(2),uid(100),uid(103),'ON-0001',1000,NOW,NOW))
        db.execute('INSERT INTO pre_inscricoes_fila (id,tenant_id,rodeio_id,modalidade_id,codigo_curto,payload_membros_json,expira_em,created_at) VALUES (?,?,?,?,?,?,?,?)',(uid(106),uid(1),uid(4),uid(7),'A7K2','[]',NOW,NOW))
        fail('pre-fila nao resgata inscricao de outro tenant','UPDATE pre_inscricoes_fila SET inscricao_gerada_id=? WHERE id=?',(uid(104),uid(106)))
        db.execute('UPDATE pre_inscricoes_fila SET inscricao_gerada_id=?,status=\'RESGATADA\' WHERE id=?',(uid(10),uid(106)))
        ok('resgate de pre-fila do proprio escopo aceito',db.execute('SELECT status FROM pre_inscricoes_fila WHERE id=?',(uid(106),)).fetchone()[0]=='RESGATADA')
        # Correção legítima: desativa versão antiga, cria substituta, liga versões.
        db.execute('UPDATE julgamentos SET is_superseded=1 WHERE id=?',(uid(17),))
        db.execute(judging_sql,(uid(107),uid(108),*base,0,0))
        db.execute('UPDATE julgamentos SET superseded_by=? WHERE id=?',(uid(107),uid(17)))
        ok('supersessao legitima preserva original e nova versao',db.execute('SELECT count(*) FROM julgamentos WHERE is_superseded=0').fetchone()[0]==1 and db.execute('SELECT superseded_by FROM julgamentos WHERE id=?',(uid(17),)).fetchone()[0]==uid(107))
        fail('vinculo de supersessao registrado nao pode ser removido','UPDATE julgamentos SET superseded_by=NULL WHERE id=?',(uid(17),))
        fail('ciclo de supersessao rejeitado','UPDATE julgamentos SET is_superseded=1,superseded_by=? WHERE id=?',(uid(17),uid(107)))
        # Registros consumidos não podem ser reutilizados nem perder o vínculo.
        fail('credito consumido nao pode voltar a disponivel','UPDATE creditos_competidores SET utilizado=0,utilizado_inscricao_id=NULL WHERE id=?',(uid(102),))
        fail('credito consumido nao pode ter valor alterado','UPDATE creditos_competidores SET valor_centavos=2000 WHERE id=?',(uid(102),))
        fail('credito consumido nao pode ser excluido','DELETE FROM creditos_competidores WHERE id=?',(uid(102),))
        fail('credito consumido nao pode ser substituido',credit_sql.replace('INSERT INTO','INSERT OR REPLACE INTO'),(uid(102),uid(1),uid(8),uid(4),1000,NOW))
        fail('pre-fila resgatada nao pode ser reaberta',"UPDATE pre_inscricoes_fila SET status='AGUARDANDO_BALCAO',inscricao_gerada_id=NULL WHERE id=?",(uid(106),))
        fail('pre-fila resgatada nao pode ser excluida','DELETE FROM pre_inscricoes_fila WHERE id=?',(uid(106),))
        fail('pre-fila resgatada nao pode ser substituida por codigo','INSERT OR REPLACE INTO pre_inscricoes_fila (id,tenant_id,rodeio_id,modalidade_id,codigo_curto,payload_membros_json,expira_em,created_at) VALUES (?,?,?,?,?,?,?,?)',(uid(109),uid(1),uid(4),uid(7),'A7K2','[]',NOW,NOW))
        fail('pre-fila nao pode ser resgatada sem inscricao','INSERT INTO pre_inscricoes_fila (id,tenant_id,rodeio_id,modalidade_id,codigo_curto,payload_membros_json,status,expira_em,created_at) VALUES (?,?,?,?,?,?,?,?,?)',(uid(109),uid(1),uid(4),uid(7),'B7K2','[]','RESGATADA',NOW,NOW))
        db.execute(credit_sql,(uid(110),uid(1),uid(8),uid(4),1000,NOW))
        fail('credito consumido protegido contra UPDATE OR REPLACE','UPDATE OR REPLACE creditos_competidores SET id=? WHERE id=?',(uid(102),uid(110)))
        db.execute('INSERT INTO pre_inscricoes_fila (id,tenant_id,rodeio_id,modalidade_id,codigo_curto,payload_membros_json,expira_em,created_at) VALUES (?,?,?,?,?,?,?,?)',(uid(111),uid(1),uid(4),uid(7),'B7K2','[]',NOW,NOW))
        fail('pre-fila resgatada protegida contra UPDATE OR REPLACE','UPDATE OR REPLACE pre_inscricoes_fila SET codigo_curto=? WHERE id=?',('A7K2',uid(111)))
        fail('pre-fila aguardando nao pode carregar inscricao gerada','UPDATE pre_inscricoes_fila SET inscricao_gerada_id=? WHERE id=?',(uid(10),uid(111)))
        db.execute('UPDATE pre_inscricoes_fila SET status=\'CANCELADA\' WHERE id=?',(uid(111),))
        ok('cancelamento de pre-fila ainda nao resgatada permitido',db.execute('SELECT status FROM pre_inscricoes_fila WHERE id=?',(uid(111),)).fetchone()[0]=='CANCELADA')
        ok('credito e resgate preservados',db.execute('SELECT utilizado FROM creditos_competidores WHERE id=?',(uid(102),)).fetchone()[0]==1 and db.execute('SELECT status FROM pre_inscricoes_fila WHERE id=?',(uid(106),)).fetchone()[0]=='RESGATADA')
        if db.execute("SELECT count(*) FROM sqlite_master WHERE type='table' AND name='preflight_impressoes'").fetchone()[0]:
            impressao_sql = 'INSERT INTO preflight_impressoes (client_mutation_id,rodeio_id,device_id,request_hash,referencia,status,criado_em,atualizado_em) VALUES (?,?,?,?,?,?,?,?)'
            impressao = (uid(900),uid(4),uid(901),'hash','PV-TESTE','EM_ENVIO',NOW,NOW)
            db.execute(impressao_sql, impressao)
            fail('ticket nao pode ser excluido', 'DELETE FROM preflight_impressoes WHERE client_mutation_id=?', (uid(900),))
            fail('ticket nao pode ser substituido mesmo sem gatilhos recursivos', impressao_sql.replace('INSERT INTO','INSERT OR REPLACE INTO'), impressao)
            fail('ticket nao pode ser substituido por referencia alternativa', impressao_sql.replace('INSERT INTO','INSERT OR REPLACE INTO'), (uid(903),uid(4),uid(901),'hash','PV-TESTE','EM_ENVIO',NOW,NOW))
            fail('ticket nao aceita alterar identidade', 'UPDATE preflight_impressoes SET rodeio_id=?,status=\'ENVIADO\' WHERE client_mutation_id=?', (uid(100),uid(900)))
            db.execute("UPDATE preflight_impressoes SET status='ENVIADO' WHERE client_mutation_id=?", (uid(900),))
            fail('ticket finalizado nao volta a ser enviado', "UPDATE preflight_impressoes SET status='EM_ENVIO' WHERE client_mutation_id=?", (uid(900),))
            fail('recibo nao reutiliza identificador do ticket', 'INSERT INTO mutation_receipts (client_mutation_id,tenant_id,request_hash,result_json,created_at) VALUES (?,?,?,?,?)', (uid(900),uid(1),'hash','{}',NOW))
            db.execute('INSERT INTO mutation_receipts (client_mutation_id,tenant_id,request_hash,result_json,created_at) VALUES (?,?,?,?,?)', (uid(902),uid(1),'hash','{}',NOW))
            fail('ticket nao reutiliza identificador de recibo', impressao_sql, (uid(902),uid(4),uid(901),'hash','PV-OUTRO','EM_ENVIO',NOW,NOW))
        if db.execute("SELECT count(*) FROM sqlite_master WHERE type='table' AND name='impressoes'").fetchone()[0]:
            papel_sql = 'INSERT INTO impressoes (client_mutation_id,tenant_id,rodeio_id,usuario_id,device_id,tipo,registro_id,request_hash,status,criado_em,atualizado_em) VALUES (?,?,?,?,?,?,?,?,?,?,?)'
            papel = (uid(910),uid(1),uid(4),uid(3),'balcao','INSCRICAO',uid(10),'hash','EM_ENVIO',NOW,NOW)
            fail('comprovante de inscricao de outra entidade', papel_sql, (uid(911),uid(1),uid(4),uid(3),'balcao','INSCRICAO',uid(104),'hash','EM_ENVIO',NOW,NOW))
            fail('comprovante em rodeio de outra entidade', papel_sql, (uid(911),uid(1),uid(100),uid(3),'balcao','INSCRICAO',uid(10),'hash','EM_ENVIO',NOW,NOW))
            fail('comprovante pedido por usuario de outra entidade', papel_sql, (uid(911),uid(1),uid(4),uid(90),'balcao','INSCRICAO',uid(10),'hash','EM_ENVIO',NOW,NOW))
            fail('comprovante com tipo que nao e o do registro', papel_sql, (uid(911),uid(1),uid(4),uid(3),'balcao','PREMIACAO',uid(10),'hash','EM_ENVIO',NOW,NOW))
            db.execute(papel_sql, papel)
            fail('impressao nao pode ser excluida', 'DELETE FROM impressoes WHERE client_mutation_id=?', (uid(910),))
            fail('impressao nao pode ser substituida mesmo sem gatilhos recursivos', papel_sql.replace('INSERT INTO','INSERT OR REPLACE INTO'), papel)
            fail('impressao nao troca de registro', "UPDATE impressoes SET registro_id=?,status='ENVIADO' WHERE client_mutation_id=?", (uid(93),uid(910)))
            db.execute("UPDATE impressoes SET status='INCERTO' WHERE client_mutation_id=?", (uid(910),))
            fail('impressao incerta nao volta para a fila', "UPDATE impressoes SET status='EM_ENVIO' WHERE client_mutation_id=?", (uid(910),))
            fail('impressao incerta nao vira enviada', "UPDATE impressoes SET status='ENVIADO' WHERE client_mutation_id=?", (uid(910),))
            fail('recibo nao reutiliza identificador da impressao', 'INSERT INTO mutation_receipts (client_mutation_id,tenant_id,request_hash,result_json,created_at) VALUES (?,?,?,?,?)', (uid(910),uid(1),'hash','{}',NOW))
            fail('ticket de pre-voo nao reutiliza identificador da impressao', impressao_sql, (uid(910),uid(4),uid(901),'hash','PV-NOVO','EM_ENVIO',NOW,NOW))
            fail('impressao nao reutiliza identificador do ticket', papel_sql, (uid(900),*papel[1:]))
            fail('impressao nao reutiliza identificador de recibo', papel_sql, (uid(902),*papel[1:]))
        if db.execute("SELECT count(*) FROM sqlite_master WHERE type='table' AND name='cobrancas_online'").fetchone()[0]:
            lancamento_sql = 'INSERT INTO transacoes_financeiras (id,client_mutation_id,tenant_id,rodeio_id,inscricao_id,tipo,origem,metodo,valor_bruto_centavos,valor_liquido_ctg_centavos,status,created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)'
            db.execute(lancamento_sql, (uid(920),uid(921),uid(1),uid(4),uid(93),'INSCRICAO','ONLINE','PIX',1000,900,'PENDENTE',NOW))
            fail('lancamento nao muda de valor', 'UPDATE transacoes_financeiras SET valor_bruto_centavos=1 WHERE id=?', (uid(920),))
            fail('lancamento nao muda de forma de pagamento', "UPDATE transacoes_financeiras SET metodo='DINHEIRO' WHERE id=?", (uid(920),))
            cobranca_sql = 'INSERT INTO cobrancas_online (transacao_id,tenant_id,rodeio_id,inscricao_id,provider,vence_em,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?)'
            fail('cobranca de outra inscricao rejeitada', cobranca_sql, (uid(920),uid(1),uid(4),uid(10),'SANDBOX',NOW,NOW,NOW))
            cobranca = (uid(920),uid(1),uid(4),uid(93),'SANDBOX',NOW,NOW,NOW)
            db.execute(cobranca_sql, cobranca)
            fail('cobranca sem REPLACE', cobranca_sql.replace('INSERT INTO','INSERT OR REPLACE INTO'), cobranca)
            fail('cobranca sem exclusao fisica', 'DELETE FROM cobrancas_online WHERE transacao_id=?', (uid(920),))
            db.execute("UPDATE cobrancas_online SET status='ABERTA' WHERE transacao_id=?", (uid(920),))
            fail('cobranca aberta nao volta a ser criada', "UPDATE cobrancas_online SET status='CRIANDO' WHERE transacao_id=?", (uid(920),))
            db.execute("UPDATE cobrancas_online SET status='ENCERRADA' WHERE transacao_id=?", (uid(920),))
            fail('cobranca encerrada nao reabre', "UPDATE cobrancas_online SET status='ABERTA' WHERE transacao_id=?", (uid(920),))
            aviso_sql = 'INSERT INTO webhooks_gateway (id,provider,evento_id,tipo,transacao_id,tenant_id,rodeio_id,situacao,detalhe,recebido_em) VALUES (?,?,?,?,?,?,?,?,?,?)'
            fail('aviso de pagamento em outra entidade rejeitado', aviso_sql, (uid(922),'SANDBOX','evt-1','PAGO',uid(920),uid(2),uid(4),'APLICADO','Teste',NOW))
            db.execute(aviso_sql, (uid(922),'SANDBOX','evt-1','PAGO',uid(920),uid(1),uid(4),'APLICADO','Teste',NOW))
            fail('aviso de pagamento sem REPLACE pelo evento', aviso_sql.replace('INSERT INTO','INSERT OR REPLACE INTO'), (uid(923),'SANDBOX','evt-1','PAGO',uid(920),uid(1),uid(4),'APLICADO','Teste',NOW))
            fail('aviso de pagamento imutavel', "UPDATE webhooks_gateway SET situacao='IGNORADO' WHERE id=?", (uid(922),))
            fail('aviso de pagamento sem exclusao', 'DELETE FROM webhooks_gateway WHERE id=?', (uid(922),))
            vinculo_sql = 'INSERT INTO competidores_vinculos_hub (competidor_hub_id,competidor_id,tenant_id,criado_em) VALUES (?,?,?,?)'
            fail('vinculo nao cobre cadastro existente', vinculo_sql, (uid(9),uid(8),uid(1),NOW))
            db.execute(vinculo_sql, (uid(924),uid(8),uid(1),NOW))
            fail('vinculo sem REPLACE', vinculo_sql.replace('INSERT INTO','INSERT OR REPLACE INTO'), (uid(924),uid(9),uid(1),NOW))
            fail('vinculo imutavel', 'UPDATE competidores_vinculos_hub SET competidor_id=? WHERE competidor_hub_id=?', (uid(9),uid(924)))
            fail('vinculo sem exclusao', 'DELETE FROM competidores_vinculos_hub WHERE competidor_hub_id=?', (uid(924),))
            recompra_sql = 'INSERT INTO pre_inscricoes_fila (id,tenant_id,rodeio_id,modalidade_id,codigo_curto,payload_membros_json,inscricao_origem_id,expira_em,created_at) VALUES (?,?,?,?,?,?,?,?,?)'
            fail('codigo de recompra com origem de outra entidade rejeitado', recompra_sql, (uid(925),uid(1),uid(4),uid(7),'C7K2','[]',uid(104),NOW,NOW))
            db.execute(recompra_sql, (uid(925),uid(1),uid(4),uid(7),'C7K2','[]',uid(93),NOW,NOW))
            fail('origem do codigo de recompra imutavel', 'UPDATE pre_inscricoes_fila SET inscricao_origem_id=? WHERE id=?', (uid(10),uid(925)))
            fail('aceite da pre-fila imutavel', "UPDATE pre_inscricoes_fila SET termo_aceite_versao='9' WHERE id=?", (uid(925),))
        if db.execute("SELECT count(*) FROM sqlite_master WHERE type='table' AND name='entradas_hub'").fetchone()[0]:
            entrada_sql = 'INSERT INTO entradas_hub (tenant_id,rodeio_id,tipo,registro_id,criado_em) VALUES (?,?,?,?,?)'
            fail('entrada do Hub em outra entidade rejeitada', entrada_sql, (uid(2),uid(4),'PRE_FILA',uid(925),NOW))
            fail('entrada do Hub de registro alheio rejeitada', entrada_sql, (uid(1),uid(4),'PAGAMENTO',uid(104),NOW))
            fail('entrada do Hub de tipo desconhecido rejeitada', entrada_sql, (uid(1),uid(4),'OUTRO',uid(925),NOW))
            db.execute(entrada_sql, (uid(1),uid(4),'PRE_FILA',uid(925),NOW))
            db.execute(entrada_sql, (uid(1),uid(4),'PAGAMENTO',uid(93),NOW))
            ok('entradas do Hub numeradas em sequencia', [linha[0] for linha in db.execute('SELECT seq FROM entradas_hub ORDER BY seq')] == [1, 2])
            fail('entrada do Hub sem REPLACE', 'INSERT OR REPLACE INTO entradas_hub (seq,tenant_id,rodeio_id,tipo,registro_id,criado_em) VALUES (?,?,?,?,?,?)', (1,uid(1),uid(4),'PAGAMENTO',uid(93),NOW))
            fail('entrada do Hub imutavel', 'UPDATE entradas_hub SET registro_id=? WHERE seq=1', (uid(93),))
            fail('entrada do Hub sem exclusao', 'DELETE FROM entradas_hub WHERE seq=1')
            cursor_sql = 'INSERT INTO entradas_hub_cursores (rodeio_id,seq,atualizado_em) VALUES (?,?,?)'
            db.execute(cursor_sql, (uid(4),1,NOW))
            db.execute('UPDATE entradas_hub_cursores SET seq=2 WHERE rodeio_id=?', (uid(4),))
            fail('cursor de entradas nao volta', 'UPDATE entradas_hub_cursores SET seq=1 WHERE rodeio_id=?', (uid(4),))
            fail('cursor de entradas sem REPLACE', cursor_sql.replace('INSERT INTO','INSERT OR REPLACE INTO'), (uid(4),1,NOW))
            fail('cursor de entradas sem exclusao', 'DELETE FROM entradas_hub_cursores WHERE rodeio_id=?', (uid(4),))
        if db.execute("SELECT count(*) FROM sqlite_master WHERE type='trigger' AND name='trg_premiacao_exige_evidencia'").fetchone()[0]:
            db.execute("INSERT INTO voltas_baterias (id,tenant_id,modalidade_id,cancha_id,numero_volta,fase,forca,created_at) VALUES (?,?,?,?,2,'FORCA_FINAL','A',?)", (uid(930),uid(1),uid(7),uid(5),NOW))
            premio_sql = 'INSERT INTO premiacoes_homologadas (id,tenant_id,rodeio_id,modalidade_id,forca,inscricao_id,colocacao,por_acordo_racha,valor_premio_centavos,homologado_por,homologado_por_pin_em,recibo_codigo,created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)'
            premio = lambda n, inscricao, recibo, valor=500, colocacao=1, racha=1: (uid(n),uid(1),uid(4),uid(7),'A',inscricao,colocacao,racha,valor,uid(3),NOW,recibo,NOW)
            encerrar = "UPDATE voltas_baterias SET status='HOMOLOGADA',encerrado_por_acordo_racha=1,homologada_por=?,homologada_por_pin_em=? WHERE id=?"
            fail('premiacao sem auditoria de PIN rejeitada', premio_sql, premio(931,uid(10),'PR-1'))
            db.execute(audit_sql, (uid(932),uid(1),uid(4),'voltas_baterias',uid(930),'ACORDO_RACHA',uid(3),1,'Acordo dos finalistas',NOW))
            fail('racha sem evidencia de PIN propria rejeitado', encerrar, (uid(3),NOW,uid(930)))
            db.execute('INSERT INTO homologacao_pin (id,client_mutation_id,tenant_id,rodeio_id,volta_id,usuario_id,audit_log_id,acao,verificado_em) VALUES (?,?,?,?,?,?,?,?,?)', (uid(933),uid(934),uid(1),uid(4),uid(930),uid(3),uid(932),'ACORDO_RACHA',NOW))
            fail('racha com menos de dois premiados rejeitado', encerrar, (uid(3),NOW,uid(930)))
            fail('assinatura de racha nao homologa volta comum', "UPDATE voltas_baterias SET status='HOMOLOGADA',homologada_por=?,homologada_por_pin_em=? WHERE id=?", (uid(3),NOW,uid(930)))
            fail('premiacao de racha com valor zero rejeitada', premio_sql, premio(931,uid(10),'PR-1',0))
            fail('premiacao sem recibo rejeitada', premio_sql, premio(931,uid(10),None))
            fail('assinatura de racha nao vale para premio por colocacao', premio_sql, premio(931,uid(10),'PR-1',500,2,0))
            db.execute(premio_sql, premio(931,uid(10),'PR-1'))
            db.execute(premio_sql, premio(935,uid(93),'PR-2'))
            fail('inscricao nao recebe duas premiacoes', premio_sql, premio(936,uid(10),'PR-3'))
            fail('premiacao sem REPLACE', premio_sql.replace('INSERT INTO','INSERT OR REPLACE INTO'), premio(931,uid(10),'PR-1',900))
            fail('volta nova nao nasce encerrada por racha', "INSERT INTO voltas_baterias (id,tenant_id,modalidade_id,cancha_id,numero_volta,encerrado_por_acordo_racha,created_at) VALUES (?,?,?,?,3,1,?)", (uid(937),uid(1),uid(7),uid(5),NOW))
            fail('volta classificatoria nao encerra por racha', encerrar, (uid(3),NOW,uid(16)))
            db.execute(encerrar, (uid(3),NOW,uid(930)))
            ok('racha com PIN, auditoria e premiacoes aceito', db.execute('SELECT status,encerrado_por_acordo_racha FROM voltas_baterias WHERE id=?', (uid(930),)).fetchone() == ('HOMOLOGADA',1))
            fail('valor da premiacao imutavel', 'UPDATE premiacoes_homologadas SET valor_premio_centavos=1 WHERE id=?', (uid(931),))
            fail('pagamento de premio exige horario', 'UPDATE premiacoes_homologadas SET pago=1 WHERE id=?', (uid(931),))
            db.execute('UPDATE premiacoes_homologadas SET pago=1,pago_em=? WHERE id=?', (NOW,uid(931)))
            fail('premio pago nao volta a pendente', 'UPDATE premiacoes_homologadas SET pago=0,pago_em=NULL WHERE id=?', (uid(931),))
            fail('premiacao sem exclusao fisica', 'DELETE FROM premiacoes_homologadas WHERE id=?', (uid(935),))
        if db.execute("SELECT count(*) FROM sqlite_master WHERE type='trigger' AND name='trg_credito_origem_coerente'").fetchone()[0]:
            origem_sql = 'INSERT INTO creditos_competidores (id,tenant_id,competidor_id,rodeio_origem_id,valor_centavos,created_at,inscricao_origem_id,credito_origem_id,reservado_rodeio_id) VALUES (?,?,?,?,?,?,?,?,?)'
            db.execute(inscription_sql, (uid(940),uid(941),uid(1),uid(4),uid(7),'ON-0940',1000,NOW,NOW))
            db.execute(member_sql, (uid(942),uid(940),uid(8),1))
            convertida = (uid(943),uid(1),uid(8),uid(4),1000,NOW,uid(940),None,None)
            fail('credito de inscricao ainda nao convertida rejeitado', origem_sql, convertida)
            db.execute("UPDATE inscricoes SET status_pagamento='CONVERTIDO_CREDITO' WHERE id=?", (uid(940),))
            fail('credito sem autorizacao por PIN rejeitado', origem_sql, convertida)
            db.execute(audit_sql, (uid(944),uid(1),uid(4),'rodeios',uid(4),'CONVERTER_CREDITOS',uid(3),1,'Chuva no segundo dia',NOW))
            fail('credito para quem nao e da equipe rejeitado', origem_sql, (uid(943),uid(1),uid(9),uid(4),1000,NOW,uid(940),None,None))
            db.execute(origem_sql, convertida)
            fail('mesma inscricao nao gera dois creditos para a mesma pessoa', origem_sql, (uid(945),uid(1),uid(8),uid(4),1000,NOW,uid(940),None,None))
            fail('credito disponivel sem REPLACE', origem_sql.replace('INSERT INTO','INSERT OR REPLACE INTO'), (uid(943),uid(1),uid(8),uid(4),9000,NOW,None,None,None))
            fail('valor do credito disponivel imutavel', 'UPDATE creditos_competidores SET valor_centavos=9000 WHERE id=?', (uid(943),))
            fail('titular do credito disponivel imutavel', 'UPDATE creditos_competidores SET competidor_id=? WHERE id=?', (uid(9),uid(943)))
            fail('credito disponivel sem exclusao fisica', 'DELETE FROM creditos_competidores WHERE id=?', (uid(943),))
            fail('inscricao convertida nao volta a paga', "UPDATE inscricoes SET status_pagamento='PAGO' WHERE id=?", (uid(940),))
            fail('reserva de credito em rodeio de outra entidade rejeitada', 'UPDATE creditos_competidores SET reservado_rodeio_id=? WHERE id=?', (uid(100),uid(943)))
            db.execute('INSERT INTO rodeios (id,tenant_id,nome,slug,local_parque,cidade,uf,data_inicio,data_fim,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)', (uid(946),uid(1),'Segundo rodeio','segundo','Parque','Santo Ângelo','RS','2027-01-14','2027-01-16',NOW,NOW))
            db.execute('UPDATE creditos_competidores SET reservado_rodeio_id=? WHERE id=?', (uid(946),uid(943)))
            fail('credito reservado nao passa direto a outro rodeio', 'UPDATE creditos_competidores SET reservado_rodeio_id=? WHERE id=?', (uid(4),uid(943)))
            fail('credito reservado nao paga inscricao de outro rodeio', 'UPDATE creditos_competidores SET utilizado=1,utilizado_inscricao_id=? WHERE id=?', (uid(10),uid(943)))
            fail('saldo de credito ainda nao usado rejeitado', origem_sql, (uid(947),uid(1),uid(8),uid(4),400,NOW,None,uid(943),None))
            db.execute('UPDATE creditos_competidores SET reservado_rodeio_id=NULL WHERE id=?', (uid(943),))
            db.execute('UPDATE creditos_competidores SET utilizado=1,utilizado_inscricao_id=? WHERE id=?', (uid(10),uid(943)))
            fail('saldo maior ou igual ao credito rejeitado', origem_sql, (uid(947),uid(1),uid(8),uid(4),1000,NOW,None,uid(943),None))
            db.execute(origem_sql, (uid(947),uid(1),uid(8),uid(4),400,NOW,None,uid(943),None))
            fail('credito usado gera um unico saldo', origem_sql, (uid(948),uid(1),uid(8),uid(4),300,NOW,None,uid(943),None))
            ok('credito convertido, usado e com saldo rastreavel', db.execute('SELECT valor_centavos,utilizado FROM creditos_competidores WHERE credito_origem_id=?', (uid(943),)).fetchall() == [(400,0)])
        if db.execute("SELECT count(*) FROM sqlite_master WHERE type='table' AND name='hub_substituicoes'").fetchone()[0]:
            autoridade_sql = 'INSERT INTO hub_authorities (rodeio_id,tenant_id,device_id,claimed_at) VALUES (?,?,?,?)'
            troca_sql = 'INSERT INTO hub_substituicoes (device_novo,tenant_id,rodeio_id,device_anterior,ultima_seq,piso_codigo,audit_log_id,criado_em) VALUES (?,?,?,?,?,?,?,?)'
            carga_sql = 'INSERT INTO hub_cargas (rodeio_id,tenant_id,device_id,snapshot_json,gerada_em) VALUES (?,?,?,?,?)'
            recibo_sql = 'INSERT INTO hub_sync_receipts (tenant_id,client_mutation_id,rodeio_id,hub_seq,event_type,received_at) VALUES (?,?,?,?,?,?)'
            evento_sql = 'INSERT INTO hub_eventos (client_mutation_id,tenant_id,rodeio_id,hub_seq,evento_json) VALUES (?,?,?,?,?)'
            segundo = uid(946)
            fail('carga de Hub sem autoridade rejeitada', carga_sql, (segundo,uid(1),uid(960),'{}',NOW))
            db.execute(autoridade_sql, (segundo,uid(1),uid(960),NOW))
            fail('carga de outro computador rejeitada', carga_sql, (segundo,uid(1),uid(961),'{}',NOW))
            db.execute(carga_sql, (segundo,uid(1),uid(960),'{}',NOW))
            fail('carga sem REPLACE', carga_sql.replace('INSERT INTO','INSERT OR REPLACE INTO'), (segundo,uid(1),uid(960),'{"a":1}',NOW))
            db.execute('UPDATE hub_cargas SET snapshot_json=? WHERE rodeio_id=?', ('{"versao":1}',segundo))
            fail('evento do Hub sem recibo rejeitado', evento_sql, (uid(962),uid(1),segundo,1,'{}'))
            db.execute(recibo_sql, (uid(1),uid(962),segundo,1,'TESTE',NOW))
            fail('evento do Hub com sequencia diferente do recibo rejeitado', evento_sql, (uid(962),uid(1),segundo,2,'{}'))
            db.execute(evento_sql, (uid(962),uid(1),segundo,1,'{}'))
            fail('evento do Hub sem REPLACE', evento_sql.replace('INSERT INTO','INSERT OR REPLACE INTO'), (uid(962),uid(1),segundo,1,'{"a":1}'))
            fail('evento do Hub imutavel', 'UPDATE hub_eventos SET evento_json=? WHERE client_mutation_id=?', ('{"a":1}',uid(962)))
            fail('carga imutavel depois do primeiro evento', 'UPDATE hub_cargas SET snapshot_json=? WHERE rodeio_id=?', ('{}',segundo))
            fail('autoridade nao muda sem troca registrada', 'UPDATE hub_authorities SET device_id=? WHERE rodeio_id=?', (uid(961),segundo))
            fail('troca de Hub em rodeio de outra entidade rejeitada', troca_sql, (uid(961),uid(2),segundo,uid(960),1,1000,uid(963),NOW))
            fail('troca de Hub pelo mesmo computador rejeitada', troca_sql, (uid(960),uid(1),segundo,uid(960),1,1000,uid(963),NOW))
            db.execute(troca_sql, (uid(961),uid(1),segundo,uid(960),1,1000,uid(963),NOW))
            fail('mesmo computador nao e trocado duas vezes no rodeio', troca_sql, (uid(964),uid(1),segundo,uid(960),1,1000,uid(965),NOW))
            fail('computador ja substituido nao volta por troca', troca_sql, (uid(960),uid(1),segundo,uid(961),1,1000,uid(965),NOW))
            fail('troca de Hub imutavel', 'UPDATE hub_substituicoes SET ultima_seq=9 WHERE device_novo=?', (uid(961),))
            fail('troca de Hub sem exclusao', 'DELETE FROM hub_substituicoes WHERE device_novo=?', (uid(961),))
            fail('autoridade so passa ao computador registrado na troca', 'UPDATE hub_authorities SET device_id=? WHERE rodeio_id=?', (uid(964),segundo))
            db.execute('UPDATE hub_authorities SET device_id=?,claimed_at=? WHERE rodeio_id=?', (uid(961),NOW,segundo))
            fail('autoridade nao volta ao computador substituido', 'UPDATE hub_authorities SET device_id=? WHERE rodeio_id=?', (uid(960),segundo))
            fail('evento do Hub protegido durante o rodeio', 'DELETE FROM hub_eventos WHERE rodeio_id=?', (segundo,))
            fail('carga protegida durante o rodeio', 'DELETE FROM hub_cargas WHERE rodeio_id=?', (segundo,))
            db.execute("UPDATE rodeios SET status='ENCERRADO' WHERE id=?", (segundo,))
            db.execute('DELETE FROM hub_eventos WHERE rodeio_id=?', (segundo,))
            db.execute('DELETE FROM hub_cargas WHERE rodeio_id=?', (segundo,))
            ok('copias de recuperacao saem no fim do rodeio e o recibo fica', db.execute('SELECT count(*) FROM hub_sync_receipts WHERE rodeio_id=?', (segundo,)).fetchone()[0] == 1)
        if db.execute("SELECT count(*) FROM sqlite_master WHERE type='table' AND name='links_acesso'").fetchone()[0]:
            usuario_sql = 'INSERT INTO usuarios (id,tenant_id,nome,email,role,created_at) VALUES (?,?,?,?,?,?)'
            link_sql = 'INSERT INTO links_acesso (id,tenant_id,usuario_id,tipo,criado_por,expira_em,created_at) VALUES (?,?,?,?,?,?,?)'
            historico_sql = 'INSERT INTO auditoria_entidades (id,tenant_id,origem,usuario_id,entidade_alvo,registro_id,acao,motivo,created_at) VALUES (?,?,?,?,?,?,?,?,?)'
            antes, depois = '2026-12-05T00:00:00.000Z', '2026-12-12T00:00:00.000Z'
            db.execute('INSERT INTO tenants (id,nome_entidade,slug,cidade,uf,created_at,updated_at) VALUES (?,?,?,?,?,?,?)', (uid(980),'Administração','plataforma','Santo Ângelo','RS',NOW,NOW))
            fail('administrador fora da plataforma rejeitado', usuario_sql, (uid(981),uid(1),'Admin','admin@exemplo.com','SUPER_ADMIN',NOW))
            fail('pessoa de CTG na plataforma rejeitada', usuario_sql, (uid(981),uid(980),'Admin','admin@exemplo.com','PATRAO',NOW))
            db.execute(usuario_sql, (uid(981),uid(980),'Admin','admin@exemplo.com','SUPER_ADMIN',NOW))
            db.execute(usuario_sql, (uid(982),uid(1),'Patrão','patrao@exemplo.com','PATRAO',NOW))
            fail('patrao nao vira administrador', "UPDATE usuarios SET role='SUPER_ADMIN' WHERE id=?", (uid(982),))
            fail('identificador da plataforma nao muda', "UPDATE tenants SET slug='outro' WHERE id=?", (uid(980),))
            fail('CTG nao assume o identificador da plataforma', "UPDATE tenants SET slug='plataforma' WHERE id=?", (uid(1),))
            fail('plataforma nao tem rodeio', 'INSERT INTO rodeios (id,tenant_id,nome,slug,local_parque,cidade,uf,data_inicio,data_fim,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)', (uid(983),uid(980),'Rodeio','da-plataforma','Parque','Santo Ângelo','RS','2026-12-14','2026-12-16',NOW,NOW))
            fail('link para pessoa de outra entidade rejeitado', link_sql, (uid(984),uid(2),uid(982),'CONVITE',None,depois,NOW))
            fail('link para pessoa sem e-mail rejeitado', link_sql, (uid(984),uid(1),uid(3),'CONVITE',None,depois,NOW))
            fail('link criado por outro CTG rejeitado', link_sql, (uid(984),uid(1),uid(982),'CONVITE',uid(90),depois,NOW))
            fail('link sem prazo rejeitado', link_sql, (uid(984),uid(1),uid(982),'CONVITE',uid(981),NOW,NOW))
            db.execute(link_sql, (uid(984),uid(1),uid(982),'CONVITE',uid(981),depois,NOW))
            fail('link sem REPLACE', link_sql.replace('INSERT INTO','INSERT OR REPLACE INTO'), (uid(984),uid(1),uid(982),'CONVITE',uid(981),'2027-12-12T00:00:00.000Z',NOW))
            fail('prazo do link imutavel', "UPDATE links_acesso SET expira_em='2027-12-12T00:00:00.000Z' WHERE id=?", (uid(984),))
            fail('link vencido nao pode ser usado', "UPDATE links_acesso SET usado_em='2026-12-13T00:00:00.000Z' WHERE id=?", (uid(984),))
            db.execute('UPDATE links_acesso SET usado_em=? WHERE id=?', (antes,uid(984)))
            fail('link usado nao reabre', 'UPDATE links_acesso SET usado_em=NULL WHERE id=?', (uid(984),))
            fail('link usado nao e cancelado', 'UPDATE links_acesso SET cancelado_em=? WHERE id=?', (antes,uid(984)))
            fail('link sem exclusao', 'DELETE FROM links_acesso WHERE id=?', (uid(984),))
            fail('historico da entidade com autor de outro CTG rejeitado', historico_sql, (uid(985),uid(1),'ENTIDADE',uid(90),'tenants',uid(1),'TESTE','Teste',NOW))
            fail('historico da administracao assinado por patrao rejeitado', historico_sql, (uid(985),uid(1),'ADMINISTRACAO',uid(982),'tenants',uid(1),'TESTE','Teste',NOW))
            fail('historico sem autor so vale para comando, provedor ou a propria pessoa', historico_sql, (uid(985),uid(1),'ENTIDADE',None,'tenants',uid(1),'TESTE','Teste',NOW))
            historico = (uid(985),uid(1),'ADMINISTRACAO',uid(981),'tenants',uid(1),'TESTE','Teste',NOW)
            db.execute(historico_sql, historico)
            fail('historico da entidade sem REPLACE', historico_sql.replace('INSERT INTO','INSERT OR REPLACE INTO'), historico)
            fail('historico da entidade imutavel', "UPDATE auditoria_entidades SET motivo='Outro' WHERE id=?", (uid(985),))
            fail('historico da entidade sem exclusao', 'DELETE FROM auditoria_entidades WHERE id=?', (uid(985),))
        if db.execute("SELECT count(*) FROM sqlite_master WHERE type='table' AND name='ligacoes_gestaoctg'").fetchone()[0]:
            ligacao_sql = 'INSERT INTO ligacoes_gestaoctg (tenant_id,ctg_id,ctg_nome,ligado_por,ligado_em) VALUES (?,?,?,?,?)'
            liberar_sql = 'UPDATE ligacoes_gestaoctg SET lacadores_autorizado_por=?, lacadores_autorizado_em=?, lacadores_pedido_em=? WHERE tenant_id=?'
            lacador_sql = 'INSERT INTO lacadores_entidade (tenant_id,cpf,nome,genero) VALUES (?,?,?,?)'
            fail('ligacao feita por patrao rejeitada', ligacao_sql, (uid(1),'7','CTG Teste',uid(982),NOW))
            fail('plataforma nao se liga a um CTG', ligacao_sql, (uid(980),'7','CTG Teste',uid(981),NOW))
            db.execute(ligacao_sql, (uid(1),'7','CTG Teste',uid(981),NOW))
            fail('mesmo CTG em duas entidades rejeitado', ligacao_sql, (uid(2),'7','CTG Teste',uid(981),NOW))
            fail('ligacao sem REPLACE', ligacao_sql.replace('INSERT INTO','INSERT OR REPLACE INTO'), (uid(2),'7','CTG Teste',uid(981),NOW))
            fail('ligacao nao troca de CTG', "UPDATE ligacoes_gestaoctg SET ctg_id='8' WHERE tenant_id=?", (uid(1),))
            fail('lacadores liberados por quem nao e o patrao rejeitados', liberar_sql, (uid(3),NOW,NOW,uid(1)))
            fail('busca de lacadores sem autorizacao rejeitada', 'UPDATE ligacoes_gestaoctg SET lacadores_em=?, lacadores_total=1 WHERE tenant_id=?', (NOW,uid(1)))
            db.execute(liberar_sql, (uid(982),NOW,NOW,uid(1)))
            fail('lacador sem CPF valido rejeitado', lacador_sql, (uid(1),'123','Teste','M'))
            fail('lacador com genero fora da lista rejeitado', lacador_sql, (uid(1),'52998224725','Teste','X'))
            db.execute(lacador_sql, (uid(1),'52998224725','Teste','M'))
            fail('autorizacao nao sai com a copia dos lacadores guardada', liberar_sql, (None,None,None,uid(1)))
            fail('ligacao nao sai com a copia dos lacadores guardada', 'DELETE FROM ligacoes_gestaoctg WHERE tenant_id=?', (uid(1),))
            db.execute('DELETE FROM lacadores_entidade WHERE tenant_id=?', (uid(1),))
            db.execute('DELETE FROM ligacoes_gestaoctg WHERE tenant_id=?', (uid(1),))
            ok('ligacao desfeita sem deixar copia', db.execute('SELECT (SELECT count(*) FROM ligacoes_gestaoctg)+(SELECT count(*) FROM lacadores_entidade)').fetchone()[0] == 0)
        ok('foreign_key_check sem violações',db.execute('PRAGMA foreign_key_check').fetchall()==[])
        ok('integrity_check ok',db.execute('PRAGMA integrity_check').fetchone()[0]=='ok')
        db.close()
    print(f'{passed} verificações SQLite aprovadas; não equivalem a pnpm test.')

if __name__ == '__main__':
    run()
