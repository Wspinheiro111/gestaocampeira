import { createServer } from "node:http";
import type { Server } from "node:http";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SMTPServer } from "smtp-server";
import { afterAll, beforeAll, expect, it } from "vitest";
import { openDatabase } from "@gestao-campeira/db";
import { criarEmail } from "../src/adapters/email.js";
import { criarApi } from "../src/app.js";
import { conferirConfiguracao, lerNuvem } from "../src/nuvem/ambiente.js";
import { conferirCopias } from "../src/nuvem/conferencias.js";
import type { EstadoCopias } from "../src/nuvem/copia.js";
import { conferirUmaVez, tudoBem } from "../src/nuvem/vigia.js";
import { aoLigar, avaliar, falhando, marcarAvisado, montarAviso } from "../src/nuvem/vigia-regras.js";
import type { Conferencia, Situacoes } from "../src/nuvem/vigia-regras.js";
import { prepararBancos } from "./apoio-bancos.js";

const segredo = "chave-exclusiva-de-teste-com-mais-de-32-bytes";
let modelo: Awaited<ReturnType<typeof prepararBancos>>;
beforeAll(async () => { modelo = await prepararBancos("camp-vigia", { "cloud.db": "demonstracao" }); }, 40_000);
afterAll(() => modelo.apagar());

const em = (minutos: number): string => new Date(Date.parse("2026-12-26T12:00:00.000Z") + minutos * 60_000).toISOString();
const caiu: Conferencia = { item: "ENDERECO", ok: false, detalhe: "não respondeu" }, bom: Conferencia = { item: "ENDERECO", ok: true };

it("só avisa na terceira falha seguida, lembra uma vez por dia e conta quando voltou", () => {
  let situacoes: Situacoes = {};
  const passar = (minuto: number, ...conferencias: Conferencia[]) => { situacoes = avaliar(situacoes, conferencias, em(minuto)); return montarAviso(situacoes, em(minuto), "campeira.exemplo.com.br"); };
  expect(passar(0, caiu)).toBeNull();
  expect(passar(1, bom)).toBeNull();
  expect([passar(2, caiu), passar(3, caiu)]).toEqual([null, null]);
  const primeiro = passar(4, caiu);
  expect(primeiro).toMatchObject({ assunto: "Gestão Campeira: o sistema não responde na internet", itens: ["ENDERECO"], voltaram: [] });
  // O horário é o de Brasília e o da primeira falha da série.
  expect(primeiro?.texto).toContain("desde 26/12 às 09:02");
  expect(primeiro?.texto).toContain("O computador do parque segue lançando a prova sem a nuvem.");
  // Enquanto a mensagem não sai, ela continua faltando.
  expect(passar(5, caiu)?.assunto).toBe(primeiro?.assunto);
  if (!primeiro) throw new Error("Aviso ausente.");
  situacoes = marcarAvisado(situacoes, primeiro, em(5));
  expect(passar(6, caiu)).toBeNull();
  // Outro problema entra na mesma mensagem, com o que já havia.
  const segundo = passar(7, caiu, { item: "DISCO", ok: false, detalhe: "Restam 2 GB de 50 GB." });
  expect(segundo).toMatchObject({ assunto: "Gestão Campeira: o disco do servidor está enchendo e mais 1", itens: ["ENDERECO", "DISCO"] });
  if (!segundo) throw new Error("Aviso ausente.");
  situacoes = marcarAvisado(situacoes, segundo, em(7));
  expect(passar(7 + 24 * 60 - 1, caiu)).toBeNull();
  expect(passar(7 + 24 * 60, caiu)?.itens).toEqual(["ENDERECO", "DISCO"]);
  // Uma resposta boa no meio da queda não é volta: precisa de três.
  expect(passar(1500, bom)?.voltaram).toEqual([]);
  expect(passar(1501, caiu)?.itens).toContain("ENDERECO");
  passar(1502, bom); passar(1503, bom);
  const volta = passar(1504, bom, { item: "DISCO", ok: true });
  expect(volta).toMatchObject({ assunto: "Gestão Campeira: tudo voltou ao normal", itens: [], voltaram: ["ENDERECO", "DISCO"] });
  expect(volta?.texto).toContain("Resolvido: o sistema não responde na internet. Estava assim desde 26/12 às 09:02.");
  if (!volta) throw new Error("Aviso ausente.");
  situacoes = marcarAvisado(situacoes, volta, em(1504));
  expect([passar(1505, bom, { item: "DISCO", ok: true }), falhando("ENDERECO", situacoes.ENDERECO)]).toEqual([null, false]);
  // O vigia religado três vezes seguidas junto com o sistema não conta como queda, mas disco cheio conta desde a primeira volta.
  for (const minuto of [1506, 1507, 1508]) expect(passar(minuto, ...aoLigar([caiu]))).toBeNull();
  expect(passar(1509, ...aoLigar([caiu, { item: "DISCO", ok: false, detalhe: "Resta 1 GB de 50 GB." }]))?.itens).toEqual(["DISCO"]);
});

it("cópia velha é problema, falha passageira não", () => {
  const agora = Date.parse(em(0)), vazio = { ultima_em: null, arrumado_em: null, erro: null };
  const estado: EstadoCopias = { desde: em(-10), LOCAL: { ...vazio, ultima_em: em(-179), erro: "Falhou agora." }, EXTERNO: vazio, ensaio: { em: null, foto_em: null, cofre: null, erro: null } };
  expect(conferirCopias(estado, true, agora).map(({ item, ok }) => [item, ok])).toEqual([["COPIA", true], ["COPIA_EXTERNA", true], ["ENSAIO", true]]);
  const velho: EstadoCopias = { ...estado, desde: em(-51 * 60), LOCAL: { ...estado.LOCAL, ultima_em: em(-180) } };
  expect(conferirCopias(velho, true, agora)).toEqual([
    { item: "COPIA", ok: false, detalhe: "A última foi em 26/12 às 06:00. Falhou agora." },
    { item: "COPIA_EXTERNA", ok: false, detalhe: "Nenhuma foi feita até agora." }, { item: "ENSAIO", ok: false, detalhe: "Nenhuma cópia foi conferida até agora." },
  ]);
  expect(conferirCopias(velho, false, agora).map(({ item }) => item)).toEqual(["COPIA", "ENSAIO"]);
  // Cópia que nunca funcionou não espera três horas para ser contada.
  const recusada: EstadoCopias = { ...estado, EXTERNO: { ultima_em: null, arrumado_em: null, erro: "O balde não existe." } };
  expect(conferirCopias(recusada, true, agora)[1]).toEqual({ item: "COPIA_EXTERNA", ok: false, detalhe: "Nenhuma foi feita até agora. O balde não existe." });
});

it("a saúde da nuvem é boa só com o banco na versão do programa, e o vigia manda o e-mail quando ela cai e quando volta", async () => {
  const copia = await modelo.copiar(), pasta = await mkdtemp(join(tmpdir(), "camp-vigia-estado-"));
  const api = await criarApi({ databaseUrl: copia.url("cloud.db"), jwtSecret: segredo, webOrigin: "https://campeira.exemplo.com.br" });
  const banco = await openDatabase({ url: copia.url("cloud.db") });
  const recebidas: string[] = [];
  let recusar = false;
  const correio = new SMTPServer({ disabledCommands: ["STARTTLS", "AUTH"], onRcptTo: (_endereco, _sessao, pronto) => { pronto(recusar ? new Error("caixa cheia") : undefined); }, onData(fluxo, _sessao, pronto) {
    const partes: Buffer[] = [];
    fluxo.on("data", (parte: Buffer) => partes.push(parte)); fluxo.on("end", () => { recebidas.push(Buffer.concat(partes).toString("utf8")); pronto(); });
  } });
  const portaDe = (servidor: Server | SMTPServer["server"]): number => { const endereco = servidor.address(); if (!endereco || typeof endereco === "string") throw new Error("Servidor sem porta."); return endereco.port; };
  const telas = createServer((_pedido, resposta) => { resposta.end("ok"); });
  try {
    expect((await api.inject("/api/v1/saude")).json()).toEqual({ situacao: "OK" });
    await api.listen({ host: "127.0.0.1", port: 0 });
    await new Promise<void>((pronto) => { telas.listen(0, "127.0.0.1", pronto); });
    await new Promise<void>((pronto) => { correio.listen(0, "127.0.0.1", () => { pronto(); }); });
    const nuvem = lerNuvem({
      DATABASE_URL: copia.url("cloud.db"), COPIA_DIR: pasta, COPIA_SENHA: segredo, WEB_ORIGIN: `http://127.0.0.1:${portaDe(telas)}`, PUBLIC_API_URL: `http://127.0.0.1:${portaDe(api.server)}`,
      SMTP_URL: `smtp://127.0.0.1:${portaDe(correio.server)}`, EMAIL_FROM: "Gestão Campeira <vigia@exemplo.com.br>", VIGIA_EMAIL: "cuida@exemplo.com.br", COPIA_EXTERNA: "",
    });
    if (!nuvem.email) throw new Error("E-mail ausente.");
    const email = criarEmail(nuvem.email);
    try {
      expect(tudoBem(await conferirUmaVez(nuvem, email))).toBe(true);
      // Banco de outra versão: a API está no ar, mas não em condições de atender.
      await banco.client.execute("UPDATE __drizzle_migrations SET created_at = created_at + 1 WHERE created_at = (SELECT max(created_at) FROM __drizzle_migrations)");
      const doente = await api.inject("/api/v1/saude");
      expect([doente.statusCode, doente.json(), doente.headers["cache-control"]]).toEqual([503, { situacao: "FALHA" }, "no-store"]);
      await conferirUmaVez(nuvem, email); await conferirUmaVez(nuvem, email);
      expect(recebidas).toHaveLength(0);
      recusar = true;
      const semCorreio = await conferirUmaVez(nuvem, email);
      expect([semCorreio.email?.erro !== null, semCorreio.itens.ENDERECO?.avisado_em, tudoBem(semCorreio)]).toEqual([true, null, false]);
      recusar = false;
      // Espera cinco minutos antes de incomodar o servidor de e-mail de novo.
      expect((await conferirUmaVez(nuvem, email)).itens.ENDERECO?.avisado_em).toBeNull();
      await envelhecerEnvio(pasta);
      expect((await conferirUmaVez(nuvem, email)).itens.ENDERECO?.avisado_em).not.toBeNull();
      expect(recebidas).toHaveLength(1);
      expect(recebidas[0]).toContain("To: cuida@exemplo.com.br");
      await banco.client.execute("UPDATE __drizzle_migrations SET created_at = created_at - 1 WHERE created_at = (SELECT max(created_at) FROM __drizzle_migrations)");
      for (let i = 0; i < 3; i++) await conferirUmaVez(nuvem, email);
      expect(recebidas).toHaveLength(2);
      expect(tudoBem(await conferirUmaVez(nuvem, email))).toBe(true);
    } finally { email.fechar(); }
  } finally {
    banco.client.close(); await api.close();
    await new Promise<void>((pronto) => { telas.close(() => { pronto(); }); }); await new Promise<void>((pronto) => { correio.close(() => { pronto(); }); });
    await copia.apagar(); await rm(pasta, { recursive: true, force: true });
  }
});

async function envelhecerEnvio(pasta: string): Promise<void> {
  const caminho = join(pasta, "estado/vigia.json"), estado = JSON.parse(await readFile(caminho, "utf8"));
  estado.email.tentado_em = new Date(Date.now() - 301_000).toISOString();
  await writeFile(caminho, JSON.stringify(estado));
}

it("diz o que está errado na configuração antes de ela ir para o ar, sem repetir nenhum valor", () => {
  const asaas = { NODE_ENV: "production", PAYMENT_PROVIDER: "ASAAS", ASAAS_API_URL: "https://api-sandbox.asaas.com", ASAAS_API_KEY: "$aact_hmlg_chave-de-teste-bem-comprida", ASAAS_WEBHOOK_TOKEN: "t".repeat(32), ASAAS_ALERT_EMAIL: "avisos@exemplo.com.br",
    PUBLIC_API_URL: "https://nuvem.exemplo.com.br", GATEWAY_PIX_FEE_CENTAVOS: "199", GATEWAY_PIX_FEE_BPS: "0", GATEWAY_CARD_FEE_CENTAVOS: "49", GATEWAY_CARD_FEE_BPS: "299" };
  expect(conferirConfiguracao({})).toEqual([]);
  expect(conferirConfiguracao(asaas)).toEqual([]);
  expect(conferirConfiguracao({ ...asaas, ASAAS_API_KEY: "curta" })).toEqual(["Pagamento, chaveApi: A chave da API do Asaas está incompleta."]);
  const varias = conferirConfiguracao({ ...asaas, ASAAS_ALERT_EMAIL: "", SMTP_URL: "smtps://alguem:segredo-do-correio@correio.exemplo.com:465", GESTAOCTG_URL: "http://sistema.exemplo.com", GESTAOCTG_SECRET: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" });
  expect(varias).toEqual(["Defina EMAIL_FROM com o remetente das mensagens.", "Defina ASAAS_ALERT_EMAIL para usar o provedor de pagamento ASAAS.",
    "GestãoCTG, url: O endereço do GestãoCTG deve usar HTTPS e não pode ter caminho.", "GestãoCTG, segredo: A senha da ligação com o GestãoCTG precisa ser variada. Gere com: openssl rand -hex 32"]);
  expect(varias.join()).not.toContain("segredo-do-correio");
});
