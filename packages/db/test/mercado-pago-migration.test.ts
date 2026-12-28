import { execFileSync } from "node:child_process";
import { copyFile, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { migrate } from "drizzle-orm/libsql/migrator";
import { afterAll, beforeAll, expect, it } from "vitest";
import { openDatabase } from "../src/client.js";

const tenant = "018f7f11-0000-7000-8000-000000000001", rodeio = "018f7f11-0000-7000-8000-000000000002", agora = "2026-12-22T10:00:00.000Z", carteira = "0b7c1d52-6a0e-4a53-8a4e-3f1f9f0c2d11";
const novo = (sufixo: number) => `018f7f11-0000-7000-9000-${String(sufixo).padStart(12, "0")}`;
const TABELAS = ["cobrancas_online", "contas_recebimento", "webhooks_gateway", "cobrancas_teste"], origem = fileURLToPath(new URL("../drizzle/", import.meta.url));
// As duas ganham a marca da conferência, vazia para o que já existia.
const COM_CONFERENCIA = new Set(["cobrancas_online", "cobrancas_teste"]);
let pasta: string, client: Awaited<ReturnType<typeof openDatabase>>["client"], antes: Record<string, unknown[]>, gatilhosAntes: string[], patrao: string;
const ler = async (tabela: string) => (await client.execute(`SELECT * FROM ${tabela} ORDER BY 1`)).rows.map((linha) => ({ ...linha }));
const gatilhos = async () => (await client.execute("SELECT name, sql FROM sqlite_master WHERE type = 'trigger' ORDER BY name")).rows.map(({ name, sql }) => `${String(name)}: ${String(sql).replace(/\s+/g, " ")}`);
const recusa = (sql: string, args: (string | number | null)[], motivo: string) => expect(client.execute({ sql, args }).then(() => "aceito", (erro: unknown) => String(erro)), sql).resolves.toContain(motivo);
const inserirConta = (id: string, provider: string, origemConta: string, dela: string) => [`INSERT INTO contas_recebimento (id, tenant_id, provider, origem, pedido, carteira, criada_por, created_at, updated_at) VALUES (?, ?, ?, ?, 'PRONTA', ?, ?, ?, ?)`, [id, tenant, provider, origemConta, dela, patrao, agora, agora]] as const;

beforeAll(async () => {
  pasta = await mkdtemp(join(tmpdir(), "camp-upgrade-mercado-pago-"));
  // O banco como está hoje no servidor: todas as mudanças antes desta, com venda, conta, teste e aviso do Asaas dentro.
  const antiga = join(pasta, "antes"), url = pathToFileURL(join(pasta, "banco.db")).href; await mkdir(join(antiga, "meta"), { recursive: true });
  const arquivos = (await readdir(origem)).filter((nome) => /^\d{4}_.*\.sql$/.test(nome)).sort(), anteriores = arquivos.filter((nome) => nome < "0017"); expect(anteriores).toHaveLength(17);
  for (const nome of anteriores) await copyFile(join(origem, nome), join(antiga, nome));
  const journal: unknown = JSON.parse(await readFile(join(origem, "meta/_journal.json"), "utf8"));
  if (typeof journal !== "object" || journal === null || !("entries" in journal) || !Array.isArray(journal.entries)) throw new Error("Journal de migrações inválido.");
  await writeFile(join(antiga, "meta/_journal.json"), JSON.stringify({ ...journal, entries: journal.entries.slice(0, 17) }));
  const aberto = await openDatabase({ url }); client = aberto.client;
  await migrate(aberto.db, { migrationsFolder: antiga });
  execFileSync(process.execPath, ["--import", "tsx", "src/seed.ts"], { env: { ...process.env, NODE_ENV: "test", DATABASE_URL: url } });
  const inscricao = String((await client.execute({ sql: "SELECT id FROM inscricoes WHERE rodeio_id = ? ORDER BY codigo_formacao LIMIT 1", args: [rodeio] })).rows[0]?.id);
  patrao = String((await client.execute({ sql: "SELECT id FROM usuarios WHERE tenant_id = ? AND role = 'PATRAO' AND ativo = 1", args: [tenant] })).rows[0]?.id);
  await client.execute({ sql: "INSERT INTO transacoes_financeiras (id, client_mutation_id, tenant_id, rodeio_id, inscricao_id, tipo, origem, metodo, valor_bruto_centavos, taxa_plataforma_centavos, taxa_gateway_centavos, valor_liquido_ctg_centavos, status, created_at) VALUES (?, ?, ?, ?, ?, 'INSCRICAO', 'ONLINE', 'PIX', 10599, 400, 199, 10000, 'PENDENTE', ?)", args: [novo(1), novo(2), tenant, rodeio, inscricao, agora] });
  await client.execute({ sql: "INSERT INTO cobrancas_online (transacao_id, tenant_id, rodeio_id, inscricao_id, provider, status, pix_copia_e_cola, vence_em, forma, created_at, updated_at) VALUES (?, ?, ?, ?, 'ASAAS', 'ABERTA', 'pix-aberto', '2026-12-24', 'PIX_DIVIDIDO', ?, ?)", args: [novo(1), tenant, rodeio, inscricao, agora, agora] });
  const [sql, args] = inserirConta(novo(3), "ASAAS", "INFORMADA", carteira); await client.execute({ sql, args: [...args] });
  await client.execute({ sql: "INSERT INTO cobrancas_teste (id, conta_id, status, valor_centavos, repasse_centavos, vence_em, criada_por, created_at, updated_at) VALUES (?, ?, 'CRIANDO', 500, 301, '2026-12-24', ?, ?, ?)", args: [novo(4), novo(3), patrao, agora, agora] });
  await client.execute({ sql: "INSERT INTO webhooks_gateway (id, provider, evento_id, tipo, transacao_id, tenant_id, rodeio_id, situacao, detalhe, recebido_em) VALUES (?, 'ASAAS', 'evt_1', 'PAYMENT_CREATED', ?, ?, ?, 'IGNORADO', 'ok', ?)", args: [novo(5), novo(1), tenant, rodeio, agora] });
  await client.execute({ sql: "INSERT INTO webhooks_gateway (id, provider, evento_id, tipo, conta_id, situacao, detalhe, recebido_em) VALUES (?, 'ASAAS', 'evt_2', 'ACCOUNT_STATUS', ?, 'APLICADO', 'ok', ?)", args: [novo(6), novo(3), agora] });
  // Cartões pagos antes desta mudança. Os dois primeiros têm o aviso de que o dinheiro caiu, com o valor certo; os outros não provam nada.
  const cartoes: [number, string, string | null, [string, number, string, string][]][] = [
    [20, "PAGO", null, [["PAYMENT_CONFIRMED", 10_599, "APLICADO", "2026-12-20"], ["PAYMENT_RECEIVED", 10_599, "IGNORADO", "2026-12-22"], ["PAYMENT_RECEIVED", 10_599, "IGNORADO", "2026-12-23"]]],
    [21, "ESTORNADO", null, [["PAYMENT_RECEIVED", 10_599, "APLICADO", "2026-12-21"]]],
    [22, "PAGO", null, [["PAYMENT_CONFIRMED", 10_599, "APLICADO", "2026-12-20"]]],
    [23, "PAGO", null, [["PAYMENT_RECEIVED", 9_000, "IGNORADO", "2026-12-22"], ["PAYMENT_RECEIVED", 10_599, "CONFERIR", "2026-12-22"]]],
    [24, "PAGO", "2026-12-19T10:00:00.000Z", [["PAYMENT_RECEIVED", 10_599, "IGNORADO", "2026-12-22"]]],
    [25, "PENDENTE", null, [["PAYMENT_RECEIVED", 10_599, "IGNORADO", "2026-12-22"]]],
  ];
  for (const [sufixo, status, disponivel, avisos] of cartoes) {
    await client.execute({ sql: "INSERT INTO transacoes_financeiras (id, client_mutation_id, tenant_id, rodeio_id, inscricao_id, tipo, origem, metodo, valor_bruto_centavos, taxa_plataforma_centavos, taxa_gateway_centavos, valor_liquido_ctg_centavos, status, disponivel_em, created_at) VALUES (?, ?, ?, ?, ?, 'INSCRICAO', 'ONLINE', 'CARTAO_CREDITO', 10599, 400, 199, 10000, ?, ?, ?)",
      args: [novo(sufixo), novo(sufixo + 100), tenant, rodeio, inscricao, status, disponivel, agora] });
    for (const [indice, [tipo, valor, situacao, dia]] of avisos.entries()) await client.execute({ sql: "INSERT INTO webhooks_gateway (id, provider, evento_id, tipo, transacao_id, tenant_id, rodeio_id, valor_centavos, situacao, detalhe, recebido_em) VALUES (?, 'ASAAS', ?, ?, ?, ?, ?, ?, ?, 'ok', ?)", args: [novo(sufixo * 100 + indice), `evt_${sufixo}_${indice}`, tipo, novo(sufixo), tenant, rodeio, valor, situacao, `${dia}T10:00:00.000Z`] });
  }
  antes = Object.fromEntries(await Promise.all(TABELAS.map(async (tabela) => [tabela, await ler(tabela)] as const))); gatilhosAntes = await gatilhos();
  await migrate(aberto.db, { migrationsFolder: origem }); await migrate(aberto.db, { migrationsFolder: origem });
}, 60_000);
afterAll(async () => { client.close(); await rm(pasta, { recursive: true, force: true }); });

it("refaz as tabelas sem perder nem mudar uma linha, e nenhuma proteção anterior some", async () => {
  for (const tabela of TABELAS) { expect(antes[tabela]?.length, tabela).toBeGreaterThan(0); expect(await ler(tabela), tabela).toEqual(antes[tabela]?.map((linha) => COM_CONFERENCIA.has(tabela) ? { ...linha as object, conferida_em: null } : linha)); }
  expect(await gatilhos()).toEqual(expect.arrayContaining(gatilhosAntes));
  expect((await client.execute("PRAGMA foreign_key_check")).rows).toHaveLength(0); expect((await client.execute("PRAGMA integrity_check")).rows[0]?.[0]).toBe("ok");
});

it("marca como recebido o cartão que já tinha aviso válido de dinheiro liberado, e só ele", async () => {
  const linhas = (await client.execute({ sql: "SELECT id, disponivel_em, estornado_centavos FROM transacoes_financeiras WHERE metodo = 'CARTAO_CREDITO' AND id BETWEEN ? AND ? ORDER BY id", args: [novo(20), novo(25)] })).rows;
  expect(linhas.map(({ disponivel_em }) => disponivel_em)).toEqual(["2026-12-22T10:00:00.000Z", "2026-12-21T10:00:00.000Z", null, null, "2026-12-19T10:00:00.000Z", null]);
  expect(linhas.every(({ estornado_centavos }) => estornado_centavos === 0)).toBe(true);
});

it("guarda a autorização só em conta do Mercado Pago, e cada pedido de ligação vale uma vez", async () => {
  const pedido = "INSERT INTO autorizacoes_recebimento (id, tenant_id, criada_por, expira_em, created_at) VALUES (?, ?, ?, '2026-12-22T10:20:00.000Z', ?)", naoPatrao = String((await client.execute({ sql: "SELECT id FROM usuarios WHERE tenant_id = ? AND role <> 'PATRAO' LIMIT 1", args: [tenant] })).rows[0]?.id);
  await recusa(pedido, [novo(10), tenant, naoPatrao, agora], "Pedido de ligacao invalido"); await client.execute({ sql: pedido, args: [novo(10), tenant, patrao, agora] });
  await recusa("UPDATE autorizacoes_recebimento SET expira_em = '2027-01-01T00:00:00.000Z', usada_em = ? WHERE id = ?", [agora, novo(10)], "cada um vale uma vez");
  await client.execute({ sql: "UPDATE autorizacoes_recebimento SET usada_em = ? WHERE id = ?", args: [agora, novo(10)] });
  await recusa("UPDATE autorizacoes_recebimento SET usada_em = NULL WHERE id = ?", [novo(10)], "cada um vale uma vez"); await recusa("DELETE FROM autorizacoes_recebimento WHERE id = ?", [novo(10)], "exclusao fisica proibida");

  const credencial = "INSERT INTO credenciais_recebimento (conta_id, acesso_cifrado, renovacao_cifrada, expira_em, created_at, updated_at) VALUES (?, 'a', 'b', '2027-06-20T10:00:00.000Z', ?, ?)";
  await recusa(credencial, [novo(3), agora, agora], "Autorizacao de recebimento invalida");
  const trocada = inserirConta(novo(11), "MERCADO_PAGO", "AUTORIZADA", "555000111"); await recusa(trocada[0], [...trocada[1]], "Conta de recebimento invalida ou repetida");
  await client.execute({ sql: "UPDATE contas_recebimento SET vigente = 0 WHERE id = ?", args: [novo(3)] });
  // O provedor e a origem andam juntos: conta autorizada é do Mercado Pago, e só dele.
  for (const [provider, origemConta] of [["MERCADO_PAGO", "INFORMADA"], ["ASAAS", "AUTORIZADA"], ["OUTRO", "INFORMADA"]] as const) { const [sql, args] = inserirConta(novo(11), provider, origemConta, "555000111"); await recusa(sql, [...args], "CHECK"); }
  await client.execute({ sql: trocada[0], args: [...trocada[1]] }); await client.execute({ sql: credencial, args: [novo(11), agora, agora] });
  await recusa(credencial, [novo(11), agora, agora], "invalida ou repetida"); await client.execute({ sql: "UPDATE credenciais_recebimento SET situacao = 'RECONECTAR' WHERE conta_id = ?", args: [novo(11)] });
  await recusa("UPDATE credenciais_recebimento SET conta_id = ? WHERE conta_id = ?", [novo(3), novo(11)], "a conta nao muda"); await recusa("DELETE FROM credenciais_recebimento WHERE conta_id = ?", [novo(11)], "exclusao fisica proibida");
});
