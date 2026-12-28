import { execFileSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, beforeAll, expect, it } from "vitest";
import { openDatabase } from "../src/client.js";

const tenant = "018f7f11-0000-7000-8000-000000000001", rodeio = "018f7f11-0000-7000-8000-000000000002", rascunho = "018f7f11-0000-7000-8000-000000000003";
const agora = "2026-12-22T10:00:00.000Z";
const novo = (sufixo: number) => `018f7f11-0000-7000-9000-${String(sufixo).padStart(12, "0")}`;
const transacao = novo(1), presencial = novo(2);
let pasta: string, client: Awaited<ReturnType<typeof openDatabase>>["client"], inscricoes: string[];
const recusa = (sql: string, args: (string | number | null)[], motivo: string) =>
  expect(client.execute({ sql, args }).then(() => "aceito", (erro: unknown) => String(erro)), sql).resolves.toContain(motivo);

beforeAll(async () => {
  pasta = await mkdtemp(join(tmpdir(), "camp-pagamentos-"));
  const url = pathToFileURL(join(pasta, "banco.db")).href, env = { ...process.env, NODE_ENV: "test", DATABASE_URL: url };
  for (const tarefa of ["migrate", "seed"]) execFileSync(process.execPath, ["--import", "tsx", `src/${tarefa}.ts`], { env });
  ({ client } = await openDatabase({ url }));
  inscricoes = (await client.execute({ sql: "SELECT id FROM inscricoes WHERE rodeio_id = ? ORDER BY codigo_formacao LIMIT 2", args: [rodeio] })).rows.map(({ id }) => String(id));
  const inserir = (id: string, inscricao: string, origem: string) => client.execute({
    sql: "INSERT INTO transacoes_financeiras (id, client_mutation_id, tenant_id, rodeio_id, inscricao_id, tipo, origem, metodo, valor_bruto_centavos, taxa_plataforma_centavos, taxa_gateway_centavos, valor_liquido_ctg_centavos, status, created_at) VALUES (?, ?, ?, ?, ?, 'INSCRICAO', ?, 'PIX', 10599, 400, 199, 10000, 'PENDENTE', ?)",
    args: [id, novo(Number(id.slice(-3)) + 100), tenant, rodeio, inscricao, origem, agora],
  });
  await inserir(transacao, inscricoes[0] ?? "", "ONLINE");
  await inserir(presencial, inscricoes[1] ?? "", "ONLINE");
  await client.execute({ sql: "INSERT INTO cobrancas_online (transacao_id, tenant_id, rodeio_id, inscricao_id, provider, vence_em, created_at, updated_at) VALUES (?, ?, ?, ?, 'SANDBOX', '2026-12-24', ?, ?)", args: [transacao, tenant, rodeio, inscricoes[0] ?? "", agora, agora] });
}, 60_000);
afterAll(async () => { client.close(); await rm(pasta, { recursive: true, force: true }); });

it("mantém o lançamento financeiro imutável depois de criado", async () => {
  for (const mudanca of ["valor_bruto_centavos = 1", "tipo = 'ESTORNO'", "origem = 'PRESENCIAL'", "metodo = 'DINHEIRO'", "created_at = '2020-01-01T00:00:00.000Z'"])
    await recusa(`UPDATE transacoes_financeiras SET ${mudanca} WHERE id = ?`, [transacao], "Lancamento financeiro imutavel");
  await client.execute({ sql: "UPDATE transacoes_financeiras SET gateway_payment_id = 'pay_1' WHERE id = ?", args: [transacao] });
  await recusa("UPDATE transacoes_financeiras SET gateway_payment_id = 'pay_2' WHERE id = ?", [transacao], "Lancamento financeiro imutavel");
  await recusa("DELETE FROM transacoes_financeiras WHERE id = ?", [transacao], "proibida");
});

it("prende a cobrança à transação, à entidade e ao ciclo de vida", async () => {
  const inserir = "INSERT INTO cobrancas_online (transacao_id, tenant_id, rodeio_id, inscricao_id, provider, vence_em, created_at, updated_at) VALUES (?, ?, ?, ?, 'SANDBOX', '2026-12-24', ?, ?)";
  await recusa(inserir, [presencial, tenant, rascunho, inscricoes[1] ?? "", agora, agora], "Cobranca fora da entidade");
  await recusa(inserir, [presencial, tenant, rodeio, inscricoes[0] ?? "", agora, agora], "Cobranca fora da entidade");
  await recusa(inserir.replace("INSERT", "INSERT OR REPLACE"), [transacao, tenant, rodeio, inscricoes[0] ?? "", agora, agora], "Cobranca ja registrada");
  const mudar = "UPDATE cobrancas_online SET status = ? WHERE transacao_id = ?";
  for (const status of ["FALHOU", "CRIANDO", "ABERTA"]) await client.execute({ sql: mudar, args: [status, transacao] });
  await recusa(mudar, ["CRIANDO", transacao], "Transicao de cobranca invalida");
  await client.execute({ sql: mudar, args: ["ENCERRADA", transacao] });
  await recusa(mudar, ["ABERTA", transacao], "Transicao de cobranca invalida");
  await recusa("DELETE FROM cobrancas_online WHERE transacao_id = ?", [transacao], "exclusao fisica proibida");
});

it("guarda cada aviso do provedor uma vez, sem edição nem exclusão", async () => {
  const inserir = "INSERT INTO webhooks_gateway (id, provider, evento_id, tipo, transacao_id, tenant_id, rodeio_id, situacao, detalhe, recebido_em) VALUES (?, 'SANDBOX', ?, 'PAGO', ?, ?, ?, 'APLICADO', 'teste', ?)";
  await client.execute({ sql: inserir, args: [novo(10), "evt_1", transacao, tenant, rodeio, agora] });
  await recusa(inserir, [novo(11), "evt_1", transacao, tenant, rodeio, agora], "Aviso de pagamento ja registrado");
  await recusa(inserir.replace("INSERT", "INSERT OR REPLACE"), [novo(10), "evt_2", transacao, tenant, rodeio, agora], "Aviso de pagamento ja registrado");
  await recusa(inserir, [novo(12), "evt_3", transacao, tenant, rascunho, agora], "fora da entidade ou do rodeio");
  await recusa(inserir, [novo(13), "evt_4", null, tenant, rodeio, agora], "fora da entidade ou do rodeio");
  await recusa("UPDATE webhooks_gateway SET situacao = 'IGNORADO' WHERE id = ?", [novo(10)], "imutavel");
  await recusa("DELETE FROM webhooks_gateway WHERE id = ?", [novo(10)], "exclusao fisica proibida");
});

it("não deixa trocar o vínculo de cadastro nem o aceite da pré-fila", async () => {
  const [cadastro] = (await client.execute("SELECT id FROM competidores LIMIT 1")).rows;
  const inserir = "INSERT INTO competidores_vinculos_hub (competidor_hub_id, competidor_id, tenant_id, criado_em) VALUES (?, ?, ?, ?)";
  await client.execute({ sql: inserir, args: [novo(20), String(cadastro?.id), tenant, agora] });
  await recusa(inserir, [novo(20), String(cadastro?.id), tenant, agora], "ja vinculado");
  await recusa(inserir, [String(cadastro?.id), String(cadastro?.id), tenant, agora], "ja vinculado");
  await recusa("UPDATE competidores_vinculos_hub SET criado_em = ? WHERE competidor_hub_id = ?", ["2020-01-01T00:00:00.000Z", novo(20)], "imutavel");
  await recusa("DELETE FROM competidores_vinculos_hub", [], "exclusao fisica proibida");
  await recusa("UPDATE pre_inscricoes_fila SET termo_aceite_ip = '1.2.3.4' WHERE codigo_curto = 'A7K2'", [], "sao imutaveis");
});

it("mantém o diário do Hub em ordem, dentro do rodeio e sem edição", async () => {
  const inserir = "INSERT INTO entradas_hub (tenant_id, rodeio_id, tipo, registro_id, criado_em) VALUES (?, ?, ?, ?, ?)";
  const [prefila] = (await client.execute("SELECT id FROM pre_inscricoes_fila WHERE codigo_curto = 'A7K2'")).rows;
  for (const [tipo, registro] of [["PAGAMENTO", inscricoes[0] ?? ""], ["PRE_FILA", String(prefila?.id)], ["PAGAMENTO", inscricoes[0] ?? ""]] as const) await client.execute({ sql: inserir, args: [tenant, rodeio, tipo, registro, agora] });
  expect((await client.execute("SELECT seq, tipo FROM entradas_hub ORDER BY seq")).rows.map(({ seq, tipo }) => [Number(seq), tipo])).toEqual([[1, "PAGAMENTO"], [2, "PRE_FILA"], [3, "PAGAMENTO"]]);
  await recusa(inserir, [tenant, rascunho, "PAGAMENTO", inscricoes[0] ?? "", agora], "fora da entidade ou do rodeio");
  await recusa(inserir, [novo(30), rodeio, "PAGAMENTO", inscricoes[0] ?? "", agora], "fora da entidade ou do rodeio");
  await recusa(inserir, [tenant, rodeio, "PRE_FILA", inscricoes[0] ?? "", agora], "fora da entidade ou do rodeio");
  await recusa(inserir, [tenant, rodeio, "OUTRO", inscricoes[0] ?? "", agora], "ck_entradas_hub_tipo");
  await recusa("INSERT OR REPLACE INTO entradas_hub (seq, tenant_id, rodeio_id, tipo, registro_id, criado_em) VALUES (1, ?, ?, 'PAGAMENTO', ?, ?)", [tenant, rodeio, inscricoes[1] ?? "", agora], "ja registrada");
  await recusa("UPDATE entradas_hub SET registro_id = ? WHERE seq = 1", [inscricoes[1] ?? ""], "imutavel");
  await recusa("DELETE FROM entradas_hub WHERE seq = 3", [], "exclusao fisica proibida");

  await client.execute({ sql: "INSERT INTO entradas_hub_cursores (rodeio_id, seq, atualizado_em) VALUES (?, 2, ?)", args: [rodeio, agora] });
  await client.execute("UPDATE entradas_hub_cursores SET seq = 3");
  await recusa("UPDATE entradas_hub_cursores SET seq = 1", [], "nao pode voltar");
  await recusa("INSERT OR REPLACE INTO entradas_hub_cursores (rodeio_id, seq, atualizado_em) VALUES (?, 1, ?)", [rodeio, agora], "nao pode voltar");
  await recusa("DELETE FROM entradas_hub_cursores", [], "exclusao fisica proibida");
});

it("numera as partes da inscrição sem repetir nem misturar planos", async () => {
  const inserir = "INSERT INTO transacoes_financeiras (id, client_mutation_id, tenant_id, rodeio_id, inscricao_id, tipo, origem, metodo, valor_bruto_centavos, taxa_plataforma_centavos, taxa_gateway_centavos, valor_liquido_ctg_centavos, status, created_at, parcela_numero, parcela_total) VALUES (?, ?, ?, ?, ?, ?, ?, 'PIX', 5299, 100, 199, 5000, 'PENDENTE', ?, ?, ?)";
  const alvo = String((await client.execute({ sql: "SELECT id FROM inscricoes WHERE rodeio_id = ? ORDER BY codigo_formacao DESC LIMIT 1", args: [rodeio] })).rows[0]?.id);
  const parte = (sufixo: number, numero: number | null, total: number | null, tipo = "INSCRICAO", origem = "ONLINE") => [novo(sufixo), novo(sufixo + 100), tenant, rodeio, alvo, tipo, origem, agora, numero, total];
  const motivo = "Parte do pagamento invalida ou repetida";
  await client.execute({ sql: inserir, args: parte(30, 1, 3) });
  for (const args of [parte(31, null, null), parte(31, 1, 3), parte(31, 2, 2), parte(31, 4, 3), parte(31, 0, 3), parte(31, 2, null), parte(31, null, 3), parte(31, 1, 11), parte(31, 2, 3, "INSCRICAO", "SECRETARIA")]) await recusa(inserir, args, motivo);
  await client.execute({ sql: inserir, args: parte(31, 2, 3) });
  for (const mudanca of ["parcela_numero = 3", "parcela_total = 2"]) await recusa(`UPDATE transacoes_financeiras SET ${mudanca} WHERE id = ?`, [novo(31)], "Lancamento financeiro imutavel");
  await client.execute({ sql: "UPDATE transacoes_financeiras SET disponivel_em = ? WHERE id = ?", args: [agora, novo(31)] });
  await recusa("UPDATE transacoes_financeiras SET disponivel_em = NULL WHERE id = ?", [novo(31)], "Lancamento financeiro imutavel");
  await recusa("UPDATE cobrancas_online SET forma = 'PIX_DIVIDIDO' WHERE transacao_id = ?", [transacao], "a forma nao muda");
});

it("guarda a devolução parcial só no que veio da internet, sem diminuir nem passar do valor cobrado", async () => {
  const mudar = "UPDATE transacoes_financeiras SET estornado_centavos = ? WHERE id = ?", alvo = novo(31), motivo = "Devolucao parcial invalida";
  await client.execute({ sql: mudar, args: [2_000, alvo] });
  for (const valor of [1_999, 5_300, -1, 2_000.5]) await recusa(mudar, [valor, alvo], motivo);
  await client.execute({ sql: mudar, args: [5_299, alvo] });
  const daEntidade = "UPDATE transacoes_financeiras SET estornado_entidade_centavos = ? WHERE id = ?";
  await client.execute({ sql: daEntidade, args: [1_000, alvo] });
  for (const valor of [999, 5_300, -1, 1_000.5]) await recusa(daEntidade, [valor, alvo], motivo);
  const balcao = novo(33), inscricao = String((await client.execute({ sql: "SELECT inscricao_id FROM transacoes_financeiras WHERE id = ?", args: [alvo] })).rows[0]?.inscricao_id);
  await client.execute({ sql: "INSERT INTO transacoes_financeiras (id, client_mutation_id, tenant_id, rodeio_id, inscricao_id, tipo, origem, metodo, valor_bruto_centavos, valor_liquido_ctg_centavos, status, created_at) VALUES (?, ?, ?, ?, ?, 'INSCRICAO', 'SECRETARIA', 'PIX', 5000, 5000, 'PAGO', ?)", args: [balcao, novo(133), tenant, rodeio, inscricao, agora] });
  await recusa(mudar, [1, balcao], motivo);
});

it("nasce sem nenhuma facilidade ligada e recusa valor fora da faixa", async () => {
  expect({ ...(await client.execute({ sql: "SELECT pix_dividido, pix_parcelas_max, cartao_parcelas_max FROM rodeios WHERE id = ?", args: [rascunho] })).rows[0] }).toMatchObject({ pix_dividido: 0, pix_parcelas_max: 1, cartao_parcelas_max: 1 });
  for (const mudanca of ["pix_dividido = 2", "pix_parcelas_max = 0", "cartao_parcelas_max = 7", "cartao_parcelas_max = 2.5"]) await recusa(`UPDATE rodeios SET ${mudanca} WHERE id = ?`, [rascunho], "valor fora da faixa");
  for (const lotes of ["{}", "isto nao e json"]) await recusa("UPDATE modalidades SET lotes_json = ? WHERE rodeio_id = ?", [lotes, rodeio], "Lotes de preco invalidos");
});
