import { and, eq } from "drizzle-orm";
import { PDFDocument } from "pdf-lib";
import { v7 } from "uuid";
import { fechamentoFinanceiroSchema } from "@gestao-campeira/contracts";
import type { FechamentoFinanceiro } from "@gestao-campeira/contracts";
import { audit_logs, transacoes_financeiras, webhooks_gateway } from "@gestao-campeira/db";
import { afterAll, afterEach, beforeAll, expect, it } from "vitest";
import { prepararBancos } from "./apoio-bancos.js";
import { conversor, criarTesoureiro, pagarAntes, TESOUREIRO } from "./apoio-creditos.js";
import type { Pagas } from "./apoio-creditos.js";
import { avisarPagamento, CANCHA, comprar, DUELO, DUPLA, INDIVIDUAL, iniciarOperacao, prepararFinais, RODEIO, TENANT } from "./apoio-operacao.js";
import type { Compra, Operacao } from "./apoio-operacao.js";

let modelo: Awaited<ReturnType<typeof prepararBancos>>;
let operacao: Operacao | undefined;
beforeAll(async () => { modelo = await prepararBancos("camp-fechamento", { "cloud.db": "demonstracao", "hub.db": "vazio" }); }, 40_000);
afterEach(async () => { await operacao?.encerrar(); operacao = undefined; });
afterAll(() => modelo.apagar());

const MARIA = { cpf: "52998224725", nome: "Maria Aparecida Rolim", data_nascimento: "1990-05-10", genero: "F" }, JOSE = { cpf: "11144477735", nome: "José Antônio Prestes", data_nascimento: "1985-02-01", genero: "M" };
const MOTIVO = "Conferido pela tesouraria com o extrato", ROTA = `/api/v1/relatorios/rodeios/${RODEIO}/fechamento-financeiro`;
const RASCUNHO = "018f7f11-0000-7000-8000-000000000003";

/** O relatório como a tesouraria pede, em qualquer um dos dois serviços. */
function leitor(api: Operacao["hub"]) {
  const token = api.jwt.sign({ sub: TESOUREIRO, tenant_id: TENANT, rodeio_id: RODEIO }), headers = { authorization: `Bearer ${token}` };
  const pedir = (consulta = "") => api.inject({ method: "GET", url: `${ROTA}${consulta}`, headers });
  const ler = async (): Promise<FechamentoFinanceiro> => { const resposta = await pedir(); expect(resposta.statusCode, resposta.body).toBe(200); return fechamentoFinanceiroSchema.parse(resposta.json()); };
  const conferir = (avisoId: string, payload: object, credencial = token) => api.inject({ method: "POST", url: `${ROTA}/avisos/${avisoId}/conferir`, headers: { authorization: `Bearer ${credencial}` }, payload });
  return { token, pedir, ler, conferir };
}
const codigos = ({ avisos }: FechamentoFinanceiro) => avisos.map(({ codigo }) => codigo);
const avisoDe = ({ avisos }: FechamentoFinanceiro, codigo: string) => { const achado = avisos.find((aviso) => aviso.codigo === codigo); if (!achado) throw new Error(`Aviso ausente: ${codigo}`); return achado; };
/** O que tem de ser igual nos dois lados: tudo menos a hora, a origem do relatório e a situação. */
const comparavel = ({ fonte: _fonte, gerado_em: _gerado, situacao: _situacao, dados_do_hub_ate: _ate, ...resto }: FechamentoFinanceiro) => resto;
const linhasDoCsv = (corpo: string) => corpo.replace("\uFEFF", "").trimEnd().split("\r\n").map((linha) => linha.split(";").map((celula) => celula.replace(/^"|"$/gu, "")));
const centavos = (texto: string) => Number(texto.replace(/[^\d-]/gu, ""));

it("presta contas de todo o dinheiro do rodeio, igual no Hub e na nuvem, até fechar sem pendência", async () => {
  let pagas: Pagas[] = [], compras: Compra[] = [];
  const op = operacao = await iniciarOperacao(modelo, async (nuvem, cloud) => {
    await criarTesoureiro(nuvem);
    pagas = await pagarAntes(nuvem, INDIVIDUAL, [10000, 10000, 10000, 10000]);
    expect(await prepararFinais(nuvem, 4)).toEqual(pagas.map(({ inscricao_id }) => inscricao_id));
    compras = [await comprar(cloud, nuvem, MARIA), await comprar(cloud, nuvem, JOSE), await comprar(cloud, nuvem, JOSE, DUELO)];
  });
  const { cloud, hub, local, nuvem, get, post, receber, sincronizar, abrirCaixa, sortear, correrVolta, homologar, tokens } = op;
  const [a, b, c, d] = pagas, [maria, jose, atrasada] = compras;
  if (!a || !b || !c || !d || !maria || !jose || !atrasada) throw new Error("Pagamentos ausentes.");
  const noHub = leitor(hub), naNuvem = leitor(cloud);
  const gravada = async (id: string) => { const [linha] = await nuvem.db.select().from(transacoes_financeiras).where(eq(transacoes_financeiras.id, id)); if (!linha) throw new Error("Transação ausente."); return linha; };

  // Dinheiro que chega depois do início conta no saldo, mas o relatório avisa que ninguém decidiu.
  for (const compra of [maria, jose]) await avisarPagamento(cloud, compra.transacao_id, compra.valor, "PAGO");
  await receber();
  const [deMaria, deJose] = [await gravada(maria.transacao_id), await gravada(jose.transacao_id)];
  expect(deMaria.taxa_plataforma_centavos).toBeGreaterThan(0);
  const split = deMaria.taxa_plataforma_centavos + deJose.taxa_plataforma_centavos;
  const inicio = await noHub.ler();
  expect(inicio).toMatchObject({ situacao: "PARCIAL", fonte: "HUB", dados_do_hub_ate: null, saldo: { realizado_centavos: 60000, a_devolver_centavos: 0 } });
  expect(avisoDe(inicio, "PAGAMENTO_SEM_DECISAO")).toMatchObject({ exige_acao: true, valor_centavos: 20000, inscricoes: [maria.codigo, jose.codigo], aviso_provedor_id: null });

  const decidir = async (compra: Compra | Pagas, papel: "SECRETARIA" | "PATRAO", acao: string) => {
    const resposta = await post(`rodeios/${RODEIO}/inscricoes/${compra.inscricao_id}/decisao-online`, papel, { client_mutation_id: v7(), device_id: "balcao", transacao_id: compra.transacao_id, acao, ...(acao === "INCLUIR" ? {} : { motivo: MOTIVO }) });
    expect(resposta.statusCode, resposta.body).toBe(201);
  };
  await decidir(maria, "SECRETARIA", "INCLUIR");
  await decidir(jose, "SECRETARIA", "DEVOLVER");
  // A contestação tira o dinheiro na hora; ficar na prova é decisão da comissão.
  await avisarPagamento(cloud, d.transacao_id, d.valor + 199, "ESTORNADO");
  await receber();
  const estornado = await noHub.ler();
  expect(estornado.saldo).toMatchObject({ realizado_centavos: 50000, a_devolver_centavos: 10000 });
  expect(codigos(estornado)).toEqual(["PAGAMENTO_A_DEVOLVER", "ESTORNO_SEM_DECISAO"]);
  await decidir(d, "PATRAO", "MANTER");
  expect(avisoDe(await noHub.ler(), "ESTORNO_EQUIPE_COMPETIU")).toMatchObject({ exige_acao: false, valor_centavos: 10000 });

  const caixa = await abrirCaixa();
  for (const [pessoa, metodo] of [[MARIA, "DINHEIRO"], [{ ...JOSE, cpf: "39053344705", nome: "Pedro Rosa" }, "CARTAO_DEBITO"]] as const) {
    const inscricao = await post(`rodeios/${RODEIO}/inscricoes/turbo`, "SECRETARIA", { client_mutation_id: v7(), device_id: "balcao", sessao_caixa_id: caixa, modalidade_id: DUELO, metodo, membros: [{ cpf: pessoa.cpf, nome: pessoa.nome }] });
    expect(inscricao.statusCode, inscricao.body).toBe(201);
  }
  const vitoria = (...ids: string[]) => Object.fromEntries(ids.map((id) => [id, "POSITIVA" as const]));
  const volta = await sortear(INDIVIDUAL);
  await correrVolta(volta, vitoria(a.inscricao_id, b.inscricao_id));
  const finais: { volta_id: string; forca: string }[] = (await homologar(volta)).json().finais;
  const final = finais.find(({ forca }) => forca === "A")?.volta_id ?? "";
  await sortear(INDIVIDUAL, final);
  await correrVolta(final, vitoria(b.inscricao_id));
  expect((await homologar(final)).json()).toMatchObject({ campeao_inscricao_id: b.inscricao_id });
  const premiacao = await post(`canchas/${CANCHA}/voltas/${final}/premiacao`, "DIRETOR_CAMPEIRO", { client_mutation_id: v7(), device_id: "diretor", pin: "222222", motivo: MOTIVO,
    colocacoes: [{ inscricao_id: b.inscricao_id, colocacao: 1, valor_centavos: 50000 }, { inscricao_id: a.inscricao_id, colocacao: 2, valor_centavos: 25000 }] });
  expect(premiacao.statusCode, premiacao.body).toBe(200);
  const premios: { id: string; colocacao: number }[] = (await get(`rodeios/${RODEIO}/premiacoes`, "SECRETARIA")).json().premiacoes;
  const pagar = async (colocacao: number, sessao_caixa_id: string) => {
    const resposta = await post(`rodeios/${RODEIO}/premiacoes/${premios.find((premio) => premio.colocacao === colocacao)?.id}/pagar`, "SECRETARIA", { client_mutation_id: v7(), device_id: "balcao", metodo: "PIX", sessao_caixa_id });
    expect(resposta.statusCode, resposta.body).toBe(200);
  };
  const fecharCaixa = async (sessao_id: string, saldo_declarado_centavos: number) => {
    const resposta = await post(`financeiro/caixa/${sessao_id}/fechar`, "SECRETARIA", { client_mutation_id: v7(), device_id: "balcao", saldo_declarado_centavos });
    expect(resposta.statusCode, resposta.body).toBe(200);
  };
  await pagar(1, caixa);
  expect(codigos(await noHub.ler())).toContain("TURNO_ABERTO");
  await fecharCaixa(caixa, 14000);

  // 40.000 antes do rodeio + 20.000 tardios - 10.000 estornados + 30.000 na secretaria - 50.000 de prêmio.
  const esperado = {
    online: { recebido: { quantidade: 6, liquido_centavos: 60000, taxa_plataforma_centavos: split }, estornado: { quantidade: 1, bruto_centavos: 10199, taxa_gateway_centavos: 199, liquido_centavos: 10000 }, liquido_centavos: 50000 },
    balcao: { quantidade: 2, metodos_centavos: { DINHEIRO: 15000, PIX: 0, CARTAO_CREDITO: 0, CARTAO_DEBITO: 15000 }, total_centavos: 30000 }, creditos: { usados_centavos: 0, gerados_centavos: 0 },
    piso: { modelo_cobranca: "SPLIT_COM_PISO", aplicavel: true, minimo_centavos: 40000, split_online_centavos: split, complementar_centavos: 40000 - split }, premios: { homologados_centavos: 75000, pagos_centavos: 50000, a_pagar_centavos: 25000 },
    saldo: { realizado_centavos: 30000, premios_a_pagar_centavos: 25000, piso_complementar_centavos: 40000 - split, a_devolver_centavos: 10000, previsto_centavos: 30000 - 25000 - (40000 - split) - 10000 },
    turnos: [{ sessao_id: caixa, saldo_inicial_centavos: 0, esperado_centavos: 15000, declarado_centavos: 14000, diferenca_centavos: -1000 }],
  };
  const doHub = await noHub.ler();
  expect(doHub).toMatchObject(esperado);
  expect(codigos(doHub)).toEqual(["PAGAMENTO_A_DEVOLVER", "ESTORNO_EQUIPE_COMPETIU", "PREMIO_A_PAGAR", "DIFERENCA_CAIXA"]);
  expect(doHub.modalidades.find(({ modalidade_id }) => modalidade_id === INDIVIDUAL)).toMatchObject({ inscricoes: 5, recompras: 0, online_centavos: 50000, balcao_centavos: 0, premios_centavos: 75000 });
  expect(doHub.modalidades.find(({ modalidade_id }) => modalidade_id === DUELO)).toMatchObject({ inscricoes: 2, online_centavos: 0, balcao_centavos: 30000, premios_centavos: 0 });
  await sincronizar();
  const daNuvem = await naNuvem.ler();
  expect(comparavel(daNuvem)).toEqual(comparavel(doHub));
  expect(daNuvem).toMatchObject({ situacao: "PARCIAL", fonte: "NUVEM", erp: { configurado: false, enviado_em: null } });
  expect(daNuvem.dados_do_hub_ate).not.toBeNull();

  // Planilha e PDF saem dos mesmos números, sem nome nem CPF de competidor.
  const planilha = await naNuvem.pedir("?formato=csv"), papel = await naNuvem.pedir("?formato=pdf");
  expect(planilha.headers).toMatchObject({ "content-type": "text/csv; charset=utf-8", "content-disposition": 'attachment; filename="fechamento-financeiro.csv"', "cache-control": "no-store", "x-content-type-options": "nosniff" });
  expect(papel.headers).toMatchObject({ "content-type": "application/pdf", "content-disposition": 'attachment; filename="fechamento-financeiro.pdf"', "cache-control": "no-store" });
  expect(linhasDoCsv((await noHub.pedir("?formato=csv")).body)).toEqual(linhasDoCsv(planilha.body));
  const [titulos = [], ...linhas] = linhasDoCsv(planilha.body), coluna = titulos.indexOf("Efeito no saldo");
  expect(linhas).toHaveLength(4 + 2 + 1 + 2 + 1);
  expect(linhas.reduce((soma, linha) => soma + centavos(linha[coluna] ?? ""), 0)).toBe(30000);
  expect((await PDFDocument.load(papel.rawPayload)).getPageCount()).toBeGreaterThan(0);
  for (const { nome, cpf } of [MARIA, JOSE]) for (const corpo of [planilha.body, JSON.stringify(daNuvem)]) { expect(corpo).not.toContain(nome); expect(corpo).not.toContain(cpf); }

  // Só patrão e tesouraria, dentro da própria entidade e do próprio rodeio.
  for (const papel of ["DIRETOR_CAMPEIRO", "JUIZ_CHEFE", "JUIZ", "NARRADOR", "SECRETARIA"] as const) expect((await get(`relatorios/rodeios/${RODEIO}/fechamento-financeiro`, papel)).statusCode).toBe(403);
  expect((await get(`relatorios/rodeios/${RODEIO}/fechamento-financeiro`, "PATRAO")).statusCode).toBe(200);
  expect((await hub.inject({ method: "GET", url: ROTA })).statusCode).toBe(401);
  expect((await hub.inject({ method: "GET", url: ROTA, headers: { authorization: `Bearer ${hub.jwt.sign({ sub: TESOUREIRO, tenant_id: v7(), rodeio_id: RODEIO })}` } })).statusCode).toBe(401);
  expect((await cloud.inject({ method: "GET", url: ROTA.replace(RODEIO, RASCUNHO), headers: { authorization: `Bearer ${naNuvem.token}` } })).statusCode).toBe(404);
  expect((await naNuvem.pedir("?formato=xml")).statusCode).toBe(422);
  expect((await naNuvem.pedir("?detalhe=1")).statusCode).toBe(422);

  // Depois do encerramento, só a nuvem acompanha o que falta; o Hub continua parcial.
  const caminhoFim = `rodeios/${RODEIO}/encerrar-operacao`, previa = (await get(caminhoFim, "PATRAO")).json();
  const fim = await post(caminhoFim, "PATRAO", { client_mutation_id: v7(), device_id: "balcao", motivo: MOTIVO, versao_previa: previa.versao });
  expect(fim.statusCode, fim.body).toBe(200);
  const segundoTurno = await abrirCaixa();
  await pagar(2, segundoTurno);
  await fecharCaixa(segundoTurno, 0);
  await sincronizar();
  expect(await naNuvem.ler()).toMatchObject({ situacao: "CONFERIR", rodeio: { status: "ENCERRADO" }, premios: { a_pagar_centavos: 0 }, saldo: { realizado_centavos: 5000, a_devolver_centavos: 10000 } });
  await avisarPagamento(cloud, jose.transacao_id, jose.valor, "ESTORNADO");
  const fechado = await naNuvem.ler();
  expect(fechado).toMatchObject({ situacao: "FECHADO", saldo: { realizado_centavos: -5000, a_devolver_centavos: 0 }, piso: { split_online_centavos: deMaria.taxa_plataforma_centavos } });
  expect(codigos(fechado)).toEqual(["ESTORNO_EQUIPE_COMPETIU", "DIFERENCA_CAIXA"]);
  expect(await noHub.ler()).toMatchObject({ situacao: "PARCIAL", saldo: { realizado_centavos: 5000, a_devolver_centavos: 10000 } });

  // Valor diferente do cobrado: o sistema não adivinha. A tesouraria confere e dá baixa com motivo.
  expect(await avisarPagamento(cloud, atrasada.transacao_id, atrasada.valor - 1, "PAGO")).toBe("CONFERIR");
  const pendente = await naNuvem.ler(), aviso = avisoDe(pendente, "PROVEDOR_CONFERIR"), avisoId = aviso.aviso_provedor_id ?? "";
  expect(pendente.situacao).toBe("CONFERIR");
  expect(aviso).toMatchObject({ exige_acao: true, valor_centavos: atrasada.valor - 1, inscricoes: [atrasada.codigo], mensagem: "Aviso do provedor de pagamento: Valor recebido diferente do valor cobrado." });
  const baixa = { client_mutation_id: v7(), motivo: MOTIVO };
  expect((await naNuvem.conferir(avisoId, { ...baixa, motivo: "ok" })).statusCode).toBe(422);
  expect((await naNuvem.conferir(v7(), baixa)).statusCode).toBe(404);
  expect((await naNuvem.conferir(avisoId, baixa, cloud.jwt.sign({ ...hub.jwt.verify<{ sub: string }>(tokens.SECRETARIA) }))).statusCode).toBe(403);
  expect((await noHub.conferir(avisoId, baixa)).statusCode).toBe(404);
  const respostas = await Promise.all([naNuvem.conferir(avisoId, baixa), naNuvem.conferir(avisoId, baixa)]);
  expect(respostas.map(({ statusCode }) => statusCode)).toEqual([200, 200]);
  expect(respostas[1]?.json()).toEqual(respostas[0]?.json());
  expect((await naNuvem.conferir(avisoId, { ...baixa, motivo: "Outro motivo com o mesmo número" })).json()).toEqual({ erro: "Identificador da solicitação já utilizado." });
  expect((await naNuvem.conferir(avisoId, { ...baixa, client_mutation_id: v7() })).json()).toEqual({ erro: "Este aviso já foi conferido." });
  expect(await nuvem.db.select().from(audit_logs).where(and(eq(audit_logs.registro_id, avisoId)))).toMatchObject([{ acao: "CONFERIR_AVISO_PAGAMENTO", usuario_id: TESOUREIRO, motivo: MOTIVO, rodeio_id: RODEIO }]);
  expect(await nuvem.db.select().from(webhooks_gateway).where(eq(webhooks_gateway.id, avisoId))).toMatchObject([{ situacao: "CONFERIR" }]);
  expect(await naNuvem.ler()).toMatchObject({ situacao: "FECHADO", saldo: fechado.saldo });

  // Quem paga depois do fim não entra na prova: o valor aparece como devolução até o provedor confirmar o estorno.
  await avisarPagamento(cloud, atrasada.transacao_id, atrasada.valor, "PAGO");
  const tardio = await naNuvem.ler(), liquido = (await gravada(atrasada.transacao_id)).valor_liquido_ctg_centavos;
  expect(tardio).toMatchObject({ situacao: "CONFERIR", saldo: { realizado_centavos: liquido - 5000, a_devolver_centavos: liquido } });
  expect(tardio.saldo.a_devolver_centavos).toBe(avisoDe(tardio, "PAGAMENTO_A_DEVOLVER").valor_centavos);
  expect(codigos(tardio)).toEqual(["PAGAMENTO_A_DEVOLVER", "ESTORNO_EQUIPE_COMPETIU", "DIFERENCA_CAIXA"]);
  await avisarPagamento(cloud, atrasada.transacao_id, atrasada.valor, "ESTORNADO");
  expect(await naNuvem.ler()).toMatchObject({ situacao: "FECHADO", saldo: fechado.saldo });
  expect(await local.db.select().from(audit_logs).where(eq(audit_logs.acao, "CONFERIR_AVISO_PAGAMENTO"))).toEqual([]);
}, 90_000);

it("no rodeio cancelado por chuva, o crédito não muda o saldo e o estorno posterior pede conferência", async () => {
  let duplas: Pagas[] = [];
  const op = operacao = await iniciarOperacao(modelo, async (nuvem) => { await criarTesoureiro(nuvem); duplas = await pagarAntes(nuvem, DUPLA, [24000, 24001]); });
  const { hub, cloud, sincronizar } = op, noHub = leitor(hub), naNuvem = leitor(cloud);
  const antes = await noHub.ler();
  const tesouraria = conversor(hub, noHub.token);
  expect((await tesouraria.converter(await tesouraria.corpo())).json()).toMatchObject({ creditos: 4, valor_centavos: 48001 });
  const depois = await noHub.ler();
  expect(depois.saldo).toEqual({ ...antes.saldo, realizado_centavos: 48001 });
  expect(antes.saldo.realizado_centavos).toBe(48001);
  expect(depois.creditos).toEqual({ usados_centavos: 0, gerados_centavos: 48001 });
  expect(depois.modalidades.find(({ modalidade_id }) => modalidade_id === DUPLA)).toMatchObject({ inscricoes: 2, online_centavos: 48001 });
  await sincronizar();
  const final = await naNuvem.ler();
  expect(comparavel(final)).toEqual(comparavel(depois));
  expect(final).toMatchObject({ situacao: "FECHADO", rodeio: { status: "CANCELADO_CHUVA" }, avisos: [] });

  const [primeira] = duplas;
  if (!primeira) throw new Error("Pagamento ausente.");
  await avisarPagamento(cloud, primeira.transacao_id, primeira.valor + 199, "ESTORNADO");
  const estornado = await naNuvem.ler();
  expect(estornado).toMatchObject({ situacao: "CONFERIR", saldo: { realizado_centavos: 24001 }, creditos: { gerados_centavos: 48001 } });
  expect(codigos(estornado)).toEqual(["PROVEDOR_CONFERIR"]);
  expect((await naNuvem.conferir(avisoDe(estornado, "PROVEDOR_CONFERIR").aviso_provedor_id ?? "", { client_mutation_id: v7(), motivo: MOTIVO })).statusCode).toBe(200);
  expect((await naNuvem.ler()).situacao).toBe("FECHADO");
}, 60_000);
