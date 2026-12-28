import { afterEach, expect, it, vi } from "vitest";
import { v7 } from "uuid";
import { z } from "zod";
import { TERMO_INSCRICAO, checkoutSchema, cobrancaPublicaSchema, membrosParaRodeioSchema, rodeioPublicoSchema } from "@gestao-campeira/contracts";
import type { PlacarPortal, RodeioPublico } from "@gestao-campeira/contracts";
import { ErroHttp } from "../src/lib/api";
import { integranteVazio } from "../src/lib/balcao-secretaria";
import type { Integrante } from "../src/lib/balcao-secretaria";
import { SITUACOES, abaDe, agruparResultados, aindaMuda, avisoDoCartao, avisoDoLote, categoriaDoFormulario, chaveDoCavalo, codigoDaInscricao, enviarAoPortal, guardarInscricao, inscricoesGuardadas, insistir, momento, montarInscricao, opcoesDePagamento, origemDosDados, pagadorDoIntegrante, pagadoresPossiveis, pedidoPortal, periodo, precoDe, procurarEquipe, vendaDaModalidade } from "../src/lib/portal";
import type { RascunhoPortal, RespostaPortal } from "../src/lib/portal";

const ANA = "52998224725", BENTO = "11144477735", MAE = "39053344705", INICIO = "2027-01-15";
const preco = (inscricao: number, pix: number | null = inscricao + 199) => ({ inscricao_centavos: inscricao, total_pix_centavos: pix, total_cartao_centavos: pix === null ? null : pix + 300, balcao_centavos: inscricao, lote: null, pix_dividido: null, pix_parcelado: [], cartao_parcelado: [] });
const vaca = { id: v7(), nome: "Vaca Parada", idade_min: 5, idade_max: 12, genero: null, exige_responsavel_menor: true, preco: preco(3000) };
const individual = { id: v7(), nome: "Individual", tipo_motor: "TIRO_DE_LACO", tamanho_equipe: 1, porteira_aberta: true, preco: preco(12_000), recompra: null, categorias: [] };
const dupla = { ...individual, id: v7(), nome: "Laço Dupla", tamanho_equipe: 2 }, mirim = { ...individual, id: v7(), nome: "Mirim", categorias: [vaca] };
const rodeio: RodeioPublico = rodeioPublicoSchema.parse({
  nome: "38º Rodeio", slug: "38-rodeio", entidade: "CTG Teste", local_parque: "Parque", cidade: "Santo Ângelo", uf: "RS", data_inicio: INICIO, data_fim: "2027-01-17", status: "INSCRICOES_ABERTAS", inscricoes_abertas: true, termo: TERMO_INSCRICAO,
  pagamento_online: { disponivel: true, demonstracao: true, cartao: true, motivo_bloqueio_cartao: null, dias_ate_inicio: 24, provedor: "SANDBOX", exige_email: false, cartao_vezes_na_pagina: null }, modalidades: [individual, dupla, mirim],
});
const pessoa = (cpf: string, nome: string, dados: Partial<Integrante> = {}): Integrante => ({ ...integranteVazio(), cpf, nome, nascimento: "1990-05-10", ...dados });
const rascunho = (dados: Partial<RascunhoPortal> = {}): RascunhoPortal => ({ modalidadeId: individual.id, categoriaId: "", integrantes: [pessoa(ANA, " Ana Prates ")], palavrasCavalo: [], entidadeId: null, metodo: "PIX", pagador: { cpf: ANA, nome: "Ana Prates" }, aceitouTermo: true, cienteSemReembolso: true, ...dados });
const responsavel = { nome: "Rosa Prates", cpf: MAE, telefone: "", mascarar: true, aceite_em: "2026-12-22T12:00:00.000Z" };

afterEach(() => { vi.unstubAllGlobals(); });

it("abre na inscrição antes da prova e no placar depois que ela começa, salvo pedido do endereço", () => {
  expect(abaDe(rodeio, null)).toBe("inscricao"); expect(abaDe({ status: "EM_ANDAMENTO" }, null)).toBe("placar"); expect(abaDe({ status: "ENCERRADO" }, "qualquer")).toBe("placar");
  expect(abaDe({ status: "EM_ANDAMENTO" }, "inscricao")).toBe("inscricao"); expect(abaDe(rodeio, "placar")).toBe("placar");
});

it("escreve datas e horas do parque sem depender do aparelho", () => {
  expect(periodo("2027-01-15", "2027-01-17")).toBe("15 a 17 de janeiro de 2027"); expect(periodo("2027-01-30", "2027-02-01")).toBe("30 de janeiro a 1 de fevereiro de 2027");
  expect(periodo("2027-12-31", "2028-01-02")).toBe("31 de dezembro de 2027 a 2 de janeiro de 2028"); expect(periodo("2027-03-05", "2027-03-05")).toBe("5 de março de 2027");
  const agora = Date.parse("2027-01-16T02:30:00Z");
  expect(momento("2027-01-16T01:05:00Z", agora)).toBe("às 22:05"); expect(momento("2027-01-15T01:05:00Z", agora)).toBe("em 14/01 às 22:05");
});

it("monta o pedido que o serviço aceita, com o termo em vigor e a palavra do cavalo igual para os dois", () => {
  const { faltas, corpo } = montarInscricao(rodeio, rascunho({ modalidadeId: dupla.id, integrantes: [pessoa(ANA, "Ana Prates"), pessoa(BENTO, "Bento Dorneles", { cavalo: " Tordilho " })], palavrasCavalo: ["", " Tordilho Négro "], metodo: "CARTAO_CREDITO" }));
  expect(faltas).toEqual([]);
  const lido = checkoutSchema.parse({ ...corpo, client_mutation_id: v7() });
  expect(lido).toMatchObject({ modalidade_id: dupla.id, metodo: "CARTAO_CREDITO", termo_aceite_versao: TERMO_INSCRICAO.versao, ciente_sem_reembolso: true, pagador: { nome: "Ana Prates", cpf: ANA } });
  expect(lido.membros[0]).not.toHaveProperty("chave_cavalo_compartilhado");
  expect(lido.membros[1]).toMatchObject({ nome_cavalo_opcional: "Tordilho", chave_cavalo_compartilhado: "PORTAL-TORDILHONEGRO" });
  expect(chaveDoCavalo("tordilho negro")).toBe(chaveDoCavalo(" TORDILHO-NÉGRO ")); expect(chaveDoCavalo(" - ")).toBeNull();
});

it("diz tudo o que falta de uma vez e não deixa seguir sem termo, ciência, data ou pagador", () => {
  expect(montarInscricao(rodeio, rascunho({ modalidadeId: "" })).faltas).toEqual(["Escolha a modalidade."]);
  const { faltas, corpo } = montarInscricao(rodeio, rascunho({ integrantes: [pessoa(ANA, "", { nascimento: "" })], pagador: null, aceitouTermo: false, cienteSemReembolso: false }));
  expect(corpo).toBeNull();
  expect(faltas).toEqual(["Laçador: informe o nome.", "Laçador: informe a data de nascimento.", "Informe quem vai pagar, com nome e CPF válido.", "Leia e aceite o termo de inscrição.", "Confirme que está ciente de que não há reembolso depois do início da prova."]);
});

it("exige o responsável do menor e nunca põe a cobrança no nome dele", () => {
  const crianca = pessoa(ANA, "Bibiana", { nascimento: "2018-03-15" }), dados = { modalidadeId: mirim.id, categoriaId: vaca.id };
  expect(montarInscricao(rodeio, rascunho({ ...dados, integrantes: [crianca] })).faltas).toEqual(["Bibiana: informe o nome do responsável legal.", "Bibiana: informe um CPF válido do responsável legal.", "Bibiana: marque a autorização do responsável legal."]);
  expect(pagadoresPossiveis([crianca], INICIO)).toEqual([]);
  const autorizada = { ...crianca, responsavel };
  expect(pagadoresPossiveis([autorizada, pessoa(BENTO, " Bento "), pessoa(BENTO, "Repetido"), pessoa("123", "Sem CPF")], INICIO)).toEqual([{ cpf: MAE, nome: "Rosa Prates" }, { cpf: BENTO, nome: "Bento" }]);
  const { corpo } = montarInscricao(rodeio, rascunho({ ...dados, integrantes: [autorizada], pagador: { cpf: MAE, nome: "Rosa Prates" } })), lido = checkoutSchema.parse({ ...corpo, client_mutation_id: v7() });
  expect(membrosParaRodeioSchema({ dataInicio: INICIO, exigeIdade: true, exigeResponsavel: true, tamanhoEquipe: 1, permiteTurboSimplificado: false }).safeParse(lido.membros).success).toBe(true);
  expect(lido.membros[0]?.consentimento).toMatchObject({ responsavel_legal_cpf: MAE, mascarar_nome_publico: 1 });
  expect(categoriaDoFormulario(vaca).exige_responsavel_menor).toBe(1);
});

it("só oferece pela internet a prova com porteira aberta e preço calculado", () => {
  const [prova] = rodeio.modalidades; if (!prova) throw new Error("Prova ausente.");
  expect(vendaDaModalidade(rodeio, prova)).toEqual({ online: true, motivo: null });
  expect(vendaDaModalidade(rodeio, { ...prova, porteira_aberta: false }).motivo).toContain("Porteira fechada");
  expect(vendaDaModalidade(rodeio, { ...prova, preco: preco(12_000, null) }).online).toBe(false);
  expect(vendaDaModalidade({ pagamento_online: { ...rodeio.pagamento_online, disponivel: false } }, prova).motivo).toBe("Inscrição só na secretaria do rodeio.");
  const comCategoria = rodeio.modalidades.find(({ id }) => id === mirim.id); if (!comCategoria) throw new Error("Prova ausente.");
  expect([precoDe(comCategoria, vaca.id).inscricao_centavos, precoDe(comCategoria, "").inscricao_centavos]).toEqual([3000, 12_000]);
});

it("repete sempre o mesmo pedido e só devolve a dúvida depois de insistir", async () => {
  const pedido = pedidoPortal("/x", { modalidade_id: individual.id }, z.object({ ok: z.literal(true) })), enviados: string[] = [];
  const respostas = [() => Promise.reject(new TypeError("sem rede")), () => Promise.resolve(Response.json({ erro: "Cobrança em preparo." }, { status: 503 })), () => Promise.resolve(Response.json({ ok: true }, { status: 201 }))];
  vi.stubGlobal("fetch", (_endereco: string, opcoes: RequestInit) => { enviados.push(String(opcoes.body)); return respostas[enviados.length - 1]?.() ?? Promise.reject(new Error("sem resposta")); });
  expect(await insistir(() => enviarAoPortal(pedido, "http://nuvem"), [1, 1, 1])).toEqual({ tipo: "CONFIRMADO", dados: { ok: true } });
  expect(enviados).toHaveLength(3); expect(new Set(enviados).size).toBe(1);
  const situacoes = async (status: number) => { vi.stubGlobal("fetch", () => Promise.resolve(Response.json({ erro: "Motivo." }, { status }))); return enviarAoPortal(pedido, "http://nuvem"); };
  expect(await situacoes(409)).toEqual({ tipo: "RECUSADO", mensagem: "Motivo." }); expect((await situacoes(422)).tipo).toBe("RECUSADO");
  for (const status of [408, 429, 500, 502, 503]) expect((await situacoes(status)).tipo).toBe("INCERTO");
  let vezes = 0;
  const recusa: RespostaPortal<never> = { tipo: "RECUSADO", mensagem: "Porteira fechada." };
  expect(await insistir(() => { vezes++; return Promise.resolve(recusa); }, [1, 1])).toBe(recusa); expect(vezes).toBe(1);
  expect(new ErroHttp(409, "x").status).toBe(409);
});

it("lê o código como a pessoa escreve e guarda no aparelho só código e prova", () => {
  expect([" sec 12", "SEC-0012", "on0007", "ON 12345"].map(codigoDaInscricao)).toEqual(["SEC-0012", "SEC-0012", "ON-0007", "ON-12345"]);
  expect(["", "0012", "ABC-1", "sec"].map(codigoDaInscricao)).toEqual([null, null, null, null]);
  const dados = new Map<string, string>(), armario = { getItem: (chave: string) => dados.get(chave) ?? null, setItem: (chave: string, valor: string) => { dados.set(chave, valor); } };
  const cobranca = cobrancaPublicaSchema.parse({ inscricao_id: v7(), codigo_formacao: "ON-0007", modalidade: "Individual", situacao: "AGUARDANDO_PAGAMENTO", metodo: "PIX", valor_inscricao_centavos: 12_000, valor_total_centavos: 12_199, vence_em: "2027-01-14", pix_copia_e_cola: "00020126", url_pagamento: null, demonstracao: true, provedor: "SANDBOX", forma: "UNICA", partes: [{ numero: 1, parcelas: 1, situacao: "AGUARDANDO_PAGAMENTO", valor_total_centavos: 12_199, vence_em: "2027-01-14", pix_copia_e_cola: "00020126", url_pagamento: null }] });
  guardarInscricao(armario, "a", cobranca); guardarInscricao(armario, "a", cobranca); guardarInscricao(armario, "b", { ...cobranca, inscricao_id: v7() });
  expect(inscricoesGuardadas(armario, "a")).toEqual([{ inscricao_id: cobranca.inscricao_id, codigo: "ON-0007", modalidade: "Individual" }]);
  dados.set("gestaocampeira:inscricoes:a", "{estragado"); expect(inscricoesGuardadas(armario, "a")).toEqual([]);
  // Só o pagamento confirmado pelo serviço vira "inscrita".
  expect(Object.values(SITUACOES).filter(({ tom }) => tom === "certo")).toEqual([SITUACOES.PAGA]);
  expect([aindaMuda("AGUARDANDO_PAGAMENTO"), aindaMuda("PAGA"), aindaMuda("CANCELADA")]).toEqual([true, false, false]);
});

it("diz de quando é o placar, junta resultados por força e acha a equipe sem acento", () => {
  const agora = Date.parse("2027-01-16T15:00:00Z"), correndo: PlacarPortal["rodeio"] = { id: v7(), nome: "38º Rodeio", entidade: "CTG Teste", cidade_uf: "Santo Ângelo/RS", data_inicio: INICIO, status: "EM_ANDAMENTO" };
  expect(origemDosDados({ rodeio: { ...correndo, status: "INSCRICOES_ABERTAS" }, dados_ate: null }, agora)).toBeNull();
  expect(origemDosDados({ rodeio: correndo, dados_ate: null }, agora)).toContain("ainda não enviou");
  expect(origemDosDados({ rodeio: correndo, dados_ate: "2027-01-16T14:58:00Z" }, agora)).toContain("às 11:58");
  const equipe = (codigo: string, nome: string, entidade: string | null) => ({ inscricao_id: v7(), codigo, nome_equipe: null, entidade, integrantes: [{ id: v7(), nomeExibicao: nome, entidadeNome: null, cidadeUf: null }] });
  const resultado = (forca: string | null, colocacao: number) => ({ modalidade_id: dupla.id, modalidade: "Laço Dupla", forca, colocacao, equipe: equipe(`SEC-000${colocacao}`, "Fulano", null), acordo_racha: false });
  expect(agruparResultados([resultado("A", 1), resultado("A", 2), resultado("B", 1), resultado(null, 1)]).map(({ titulo, itens }) => [titulo, itens.length])).toEqual([["Laço Dupla · Força A", 2], ["Laço Dupla · Força B", 1], ["Laço Dupla", 1]]);
  const linha = (dados: ReturnType<typeof equipe>) => ({ equipe: dados, armadas_feitas: 2, armadas_total: 4, positivas: 1, acumulado: null, resultado: null, forca: null, wo: false });
  const linhas = [linha(equipe("SEC-0001", "João Antunes", "CTG Rincão")), linha(equipe("ON-0002", "Bento Dorneles", null))];
  expect(procurarEquipe(linhas, "joao rincao").map(({ equipe: { codigo } }) => codigo)).toEqual(["SEC-0001"]); expect(procurarEquipe(linhas, "on-0002")).toHaveLength(1); expect(procurarEquipe(linhas, "  ")).toHaveLength(2); expect(procurarEquipe(linhas, "ninguém")).toEqual([]);
});

it("oferece só as formas que o rodeio aceita e monta o pedido com o plano e o valor visto", () => {
  const completo = { ...preco(24_000), lote: { ate: "2027-01-02", proximo_centavos: 26_000 }, pix_dividido: { valores_centavos: [12_201, 12_200] },
    pix_parcelado: [{ parcelas: [{ valor_centavos: 12_199, vence_em: "2026-12-30" }, { valor_centavos: 12_199, vence_em: "2027-01-10" }] }], cartao_parcelado: [{ parcelas: 2, valor_parcela_centavos: 12_600, total_centavos: 25_200 }, { parcelas: 3, valor_parcela_centavos: 8400, total_centavos: 25_200 }] };
  expect(opcoesDePagamento(preco(24_000)).map(({ forma }) => forma)).toEqual(["PIX", "CARTAO"]);
  expect(opcoesDePagamento(preco(24_000, null))).toEqual([]);
  const opcoes = opcoesDePagamento(completo);
  expect(opcoes.map(({ forma, parcelas, total_centavos }) => [forma, parcelas, total_centavos])).toEqual([["PIX", 1, 24_199], ["PIX_DIVIDIDO", 2, 24_401], ["PIX_PARCELADO", 2, 24_398], ["CARTAO", 1, 24_499], ["CARTAO_PARCELADO", 2, 25_200], ["CARTAO_PARCELADO", 3, 25_200]]);
  expect(avisoDoLote(completo)).toContain("02/01/2027"); expect(avisoDoLote(preco(1))).toBe("");
  const equipe = { modalidadeId: dupla.id, integrantes: [pessoa(ANA, "Ana Prates"), pessoa(BENTO, "Bento Dorneles")] }, opcao = (forma: string, parcelas: number) => opcoes.find((item) => item.forma === forma && item.parcelas === parcelas) ?? null;
  const pedir = (dados: Partial<RascunhoPortal>) => { const { faltas, corpo } = montarInscricao(rodeio, rascunho({ ...equipe, ...dados })); return { faltas, lido: corpo && checkoutSchema.parse({ ...corpo, client_mutation_id: v7() }) }; };
  expect(pedir({ opcao: opcao("PIX_DIVIDIDO", 2), demaisPagadores: [{ cpf: BENTO, nome: " Bento Dorneles " }] }).lido).toMatchObject({ metodo: "PIX", valor_previsto_centavos: 24_401, plano: { forma: "PIX_DIVIDIDO", demais_pagadores: [{ nome: "Bento Dorneles", cpf: BENTO }] } });
  expect(pedir({ opcao: opcao("PIX_DIVIDIDO", 2), demaisPagadores: [null] })).toEqual({ faltas: ["Parte 2: informe quem vai pagar, com nome e CPF válido."], lido: null });
  expect(pedir({ opcao: opcao("CARTAO_PARCELADO", 3) }).lido).toMatchObject({ metodo: "CARTAO_CREDITO", valor_previsto_centavos: 25_200, plano: { forma: "CARTAO_PARCELADO", parcelas: 3 } });
  expect(pedir({ opcao: opcao("PIX", 1) }).lido).toMatchObject({ metodo: "PIX", valor_previsto_centavos: 24_199, plano: { forma: "UNICA" } });
  expect(pagadorDoIntegrante(pessoa(BENTO, "Bento"), INICIO)).toEqual({ cpf: BENTO, nome: "Bento" });
});

it("no Mercado Pago pede o e-mail de quem paga e avisa dos juros antes de sair da página", () => {
  const pelo: RodeioPublico = { ...rodeio, pagamento_online: { ...rodeio.pagamento_online, provedor: "MERCADO_PAGO", exige_email: true, cartao_vezes_na_pagina: 6 } };
  expect(montarInscricao(pelo, rascunho({ emailPagador: "ana@" }))).toEqual({ faltas: ["Informe o e-mail de quem vai pagar."], corpo: null });
  const { corpo } = montarInscricao(pelo, rascunho({ emailPagador: " Ana@Exemplo.com.br " })); expect(checkoutSchema.parse({ ...corpo, client_mutation_id: v7() }).email_pagador).toBe("ana@exemplo.com.br");
  // Com os outros provedores o e-mail digitado não sai do aparelho.
  expect(montarInscricao(rodeio, rascunho({ emailPagador: "ana@exemplo.com.br" })).corpo).not.toHaveProperty("email_pagador");
  expect(avisoDoCartao(pelo.pagamento_online)).toBe("Pagamento na página do Mercado Pago, em até 6 vezes. Se parcelar, os juros são de quem paga e aparecem lá antes de confirmar.");
  expect(avisoDoCartao({ ...pelo.pagamento_online, cartao_vezes_na_pagina: 1 })).toBe("Pagamento na página do Mercado Pago."); expect(avisoDoCartao(rodeio.pagamento_online)).toBe("Pagamento na página segura do provedor.");
});
