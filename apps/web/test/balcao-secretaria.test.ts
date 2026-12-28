import { createServer } from "node:http";
import { expect, it } from "vitest";
import { v7 } from "uuid";
import { consultaBalcaoSchema, inscricaoBalcaoSchema, membrosParaRodeioSchema, modalidadeRodeioSchema, previaBalcaoSchema, recompraBalcaoSchema } from "@gestao-campeira/contracts";
import type { ModalidadeRodeio, PreviaBalcao } from "@gestao-campeira/contracts";
import { calcularPagamento, centavosDe, cpfFormatado, enviarAoHub, exigenciasDe, integranteEscolhido, integranteVazio, lerDataDigitada, montarEquipe, mostrarData, pendenciasDoRecebimento, situacaoPorteira } from "../src/lib/balcao-secretaria";
import type { Integrante } from "../src/lib/balcao-secretaria";
import { consultaDo, montarPedido, rascunhoEmUso, rascunhoVazio, trocarIntegrante, trocarModalidade, trocarParceria } from "../src/lib/rascunho-balcao";
import type { Rascunho } from "../src/lib/rascunho-balcao";

const [ANA, BENTO, CAIO, RESPONSAVEL] = ["52998224725", "11144477735", "39053344705", "15350946056"] as const;
type Categoria = ModalidadeRodeio["categorias"][number];
const DATA_INICIO = "2026-12-19", rodeio = v7();
const categoria = (dados: Partial<Categoria> = {}): Categoria => ({ id: v7(), nome: "Livre", idade_min: null, idade_max: null, genero: null, exige_responsavel_menor: 0, distancia_raia_metros: null, valor_override_centavos: null, ...dados });
function modalidade(tamanho_equipe: number, categorias: Categoria[] = []): ModalidadeRodeio {
  return modalidadeRodeioSchema.parse({
    id: v7(), nome: tamanho_equipe === 1 ? "Individual" : "Dupla", cancha_padrao_id: null, tamanho_equipe, tipo_motor: "TIRO_DE_LACO", valor_online_centavos: 10_000, valor_balcao_centavos: 12_000, valor_recompra_centavos: null, lotes: [],
    permite_inscricao_porteira_aberta: 1, permite_recompra: 0, max_recompras: 0, ordem_exibicao: 1, intervalo_minimo_descanso: 4, porteira_fechada_em: null, updated_at: "2026-12-22T12:00:00.000Z", categorias, inscricoes: 0, prefilas_ativas: 0,
    regras: { modo_avaliacao: "ACUMULATIVO_FORCAS", armadas_por_volta: tamanho_equipe, armadas_por_integrante: Array.from({ length: tamanho_equipe }, () => 1), voltas_classificatorias: 1, forcas: [{ nome: "A", min_armadas: 0, max_armadas: 1 }], desempate: "MATA_MATA_MORTE_SUBITA", permite_acordo_racha: false, premiacao: { tipo: "VALOR_FIXO", valores_fixos_centavos: { "1": 1 } } },
  });
}
const pessoa = (cpf: string, nome: string, dados: Partial<Integrante> = {}): Integrante => ({ ...integranteVazio(), cpf, nome, ...dados });
const cadastrada = (cpf: string, nome: string, dados: Partial<NonNullable<Integrante["cadastro"]>> = {}): Integrante =>
  pessoa(cpf, nome, { cadastro: { cpf, nome, data_nascimento: null, genero: null, entidade_padrao_id: null, responsavel_registrado: false, do_quadro_social: false, ...dados } });
const previa = (dados: Partial<PreviaBalcao> = {}): PreviaBalcao => previaBalcaoSchema.parse({ tipo: "INSCRICAO", modalidade: "Individual", categoria: null, valor_centavos: 12_000, encaixe: null, integrantes: [{ cpf: ANA, nome: "Ana", situacao: "NOVO", conferir: [] }], creditos: [], ...dados });
const montar = (integrantes: Integrante[], prova: ModalidadeRodeio, categoriaId = "") => montarEquipe({ modalidade: prova, categoriaId, integrantes, parcerias: [], dataInicio: DATA_INICIO });

it("lê dinheiro sem adivinhar quando o ponto deixa dúvida", () => {
  expect(["120", "120,5", "1.234,56", "R$ 1.000", "0"].map(centavosDe)).toEqual([12_000, 12_050, 123_456, 100_000, 0]);
  expect(["12.5", "12,345", "1.23,4", "-5", "", "abc", "9999999999"].map(centavosDe)).toEqual(Array(7).fill(null));
});

it("lê a data sempre em dia, mês e ano e não aceita data impossível", () => {
  expect(["15032018", "15/03/2018", "15-03-2018"].map(lerDataDigitada)).toEqual(Array(3).fill("2018-03-15"));
  expect(["1", "1503", "150320", "31022018", "00002018"].map(lerDataDigitada)).toEqual(["1", "15/03", "15/03/20", "31/02/2018", "00/00/2018"]);
  expect([mostrarData("2018-03-15"), mostrarData("31/02/2018"), mostrarData("")]).toEqual(["15/03/2018", "31/02/2018", ""]);
  expect(["", "529", "529982247", ANA].map(cpfFormatado)).toEqual(["", "529", "529.982.247", "529.982.247-25"]);
});

it("quem vem do quadro social entra como digitado, e quem já laçou aqui entra pelo cadastro", () => {
  const achado = { cpf: ANA, nome: "Ana", data_nascimento: "1990-05-10", genero: "F" as const, entidade_padrao_id: null, responsavel_registrado: false, do_quadro_social: true };
  const doQuadro = integranteEscolhido(achado), conhecida = integranteEscolhido({ ...achado, do_quadro_social: false });
  expect(doQuadro).toMatchObject({ cpf: ANA, nome: "Ana", nascimento: "1990-05-10", genero: "F", cadastro: null, do_quadro: true });
  expect(conhecida).toMatchObject({ nascimento: "", genero: "", cadastro: { cpf: ANA }, do_quadro: false });
  // O que veio do quadro social segue para o Hub, porque lá ainda não existe cadastro dela.
  expect(montar([doQuadro], modalidade(1)).corpo?.membros).toEqual([{ cpf: ANA, nome: "Ana", data_nascimento: "1990-05-10", genero: "F" }]);
  expect(integranteEscolhido({ ...achado, data_nascimento: null, genero: null })).toMatchObject({ nascimento: "", genero: "", do_quadro: true });
});

it("deixa o adulto seguir só com CPF e nome e monta um corpo que o Hub aceita", () => {
  const prova = modalidade(1), { faltas, corpo } = montar([pessoa(ANA, " Ana Prates ")], prova);
  expect(faltas).toEqual([]);
  expect(consultaBalcaoSchema.parse(corpo)).toEqual({ modalidade_id: prova.id, membros: [{ cpf: ANA, nome: "Ana Prates" }] });
  expect(montar([pessoa("52998224724", "")], prova).faltas).toEqual(["Laçador: o CPF não confere, revise os números.", "Laçador: informe o nome."]);
  expect(montar([pessoa(ANA, "Ana", { nascimento: "31/02/2018" })], prova).faltas).toEqual(["Ana: confira a data de nascimento, em dia, mês e ano."]);
  expect(montar([pessoa(ANA, "Ana", { nascimento: "2030-01-01" })], prova).faltas).toEqual(["Ana: confira a data de nascimento, em dia, mês e ano."]);
  expect(montar([pessoa(ANA, "Ana"), pessoa(ANA, "")], modalidade(2)).faltas).toEqual(["Laçador 2: informe o nome.", "Laçador 2: este CPF já está na equipe."]);
});

it("pede o responsável de todo menor e só dele, e não aceita o próprio menor como responsável", () => {
  const vaca = categoria({ nome: "Piá", idade_max: 12, exige_responsavel_menor: 1 }), prova = modalidade(1, [vaca]);
  const regra = membrosParaRodeioSchema({ dataInicio: DATA_INICIO, exigeIdade: true, exigeResponsavel: true, tamanhoEquipe: 1, permiteTurboSimplificado: true });
  expect(montar([pessoa(BENTO, "Bento")], prova, vaca.id).faltas).toEqual(["Bento: informe a data de nascimento.", "Bento: informe o nome do responsável legal.", "Bento: informe um CPF válido do responsável legal.", "Bento: marque a autorização do responsável legal."]);
  const responsavel = { nome: "José", cpf: BENTO, telefone: "", mascarar: true, aceite_em: "2026-12-22T12:00:00.000Z" }, menor = { nascimento: "2018-03-15", responsavel };
  expect(montar([pessoa(BENTO, "Bento", menor)], prova, vaca.id).faltas).toEqual(["Bento: o responsável legal precisa ser outra pessoa."]);
  const { faltas, corpo } = montar([pessoa(BENTO, "Bento", { ...menor, responsavel: { ...responsavel, cpf: RESPONSAVEL } })], prova, vaca.id);
  expect(faltas).toEqual([]);
  const lido = consultaBalcaoSchema.parse(corpo);
  expect(lido).toMatchObject({ categoria_id: vaca.id, membros: [{ data_nascimento: "2018-03-15", consentimento: { responsavel_legal_cpf: RESPONSAVEL, mascarar_nome_publico: 1 } }] });
  expect("membros" in lido && regra.safeParse(lido.membros).success).toBe(true);
  expect(montar([pessoa(BENTO, "Bento", { ...menor, nascimento: "2010-03-15" })], prova, vaca.id).faltas[0]).toBe("Bento: tem 16 anos no início do rodeio, e a categoria Piá é até 12 anos.");
  // Quem faz 18 anos no dia em que o rodeio começa já responde por si; na véspera, não.
  const exige = (nascimento: string, dados: Partial<Integrante> = {}) => exigenciasDe(pessoa(ANA, "Ana", { nascimento, ...dados }), null, DATA_INICIO).responsavel;
  expect([exige("2008-12-19"), exige("2008-12-20"), exige("", { menor: true }), exige("")]).toEqual([false, true, true, false]);
  expect(exigenciasDe(cadastrada(BENTO, "Bento", { data_nascimento: "2018-03-15", responsavel_registrado: true }), vaca, DATA_INICIO)).toMatchObject({ idade: 8, nascimento: false, responsavel: false });
});

it("não manda responsável digitado para quem é adulto", () => {
  const { corpo } = montar([pessoa(ANA, "Ana", { nascimento: "1990-01-01", responsavel: { nome: "José", cpf: RESPONSAVEL, telefone: "", mascarar: false, aceite_em: "2026-12-22T12:00:00.000Z" } })], modalidade(1));
  expect(JSON.stringify(corpo)).not.toContain(RESPONSAVEL);
});

it("confere gênero pela pessoa ou pelo cadastro", () => {
  const prendas = categoria({ nome: "Prenda", genero: "F" }), prova = modalidade(1, [prendas]);
  expect(montar([pessoa(ANA, "Ana")], prova, prendas.id).faltas).toEqual(["Ana: informe se é homem ou mulher."]);
  expect(montar([cadastrada(BENTO, "Bento", { genero: "M" })], prova, prendas.id).faltas).toEqual(["Bento: a categoria Prenda é só para mulheres."]);
  expect(montar([cadastrada(ANA, "Ana", { genero: "F" })], prova, prendas.id).faltas).toEqual([]);
  expect(montar([cadastrada(ANA, "Ana", { genero: "F" })], prova).faltas).toEqual(["Escolha a categoria."]);
});

it("usa os créditos na ordem escolhida e deixa de fora o que não faz falta", () => {
  const [um, dois] = [v7(), v7()], creditos = [{ id: um, titular: "Ana", valor_centavos: 9_000 }, { id: dois, titular: "Bento", valor_centavos: 9_000 }];
  expect(calcularPagamento(12_000, creditos, [])).toEqual({ usados: [], receber: 12_000, sobra: 0, exigeMetodo: true });
  expect(calcularPagamento(12_000, creditos, [um])).toEqual({ usados: [um], receber: 3_000, sobra: 0, exigeMetodo: true });
  expect(calcularPagamento(12_000, creditos, [dois, um])).toEqual({ usados: [dois, um], receber: 0, sobra: 6_000, exigeMetodo: false });
  expect(calcularPagamento(9_000, creditos, [um, dois, v7()])).toEqual({ usados: [um], receber: 0, sobra: 0, exigeMetodo: false });
  // Inscrição gratuita ainda precisa de uma forma: o Hub recusa pagamento sem método e sem crédito.
  expect(calcularPagamento(0, creditos, [um])).toEqual({ usados: [], receber: 0, sobra: 0, exigeMetodo: true });
});

it("segura o recebimento até conferir cadastro, descanso e forma de pagamento", () => {
  const dados = previa({ encaixe: { numero_volta: 1, posicao: 3, equipes_na_frente: 1, descanso_reduzido: true }, integrantes: [{ cpf: ANA, nome: "Ana", situacao: "CONFERIR", conferir: ["nome"] }] }), pagamento = calcularPagamento(12_000, [], []);
  expect(pendenciasDoRecebimento({ previa: dados, metodo: null, pagamento, aceitouDescanso: false })).toEqual(["Confira o cadastro antes de receber.", "Confirme o encaixe com descanso reduzido.", "Escolha a forma de pagamento."]);
  expect(pendenciasDoRecebimento({ previa: previa(), metodo: "PIX", pagamento, aceitouDescanso: false })).toEqual([]);
  expect([situacaoPorteira({ porteira_fechada_em: "2026-12-22T12:00:00.000Z", permite_inscricao_porteira_aberta: 1 }).aberta, situacaoPorteira({ porteira_fechada_em: null, permite_inscricao_porteira_aberta: 0 }).aberta]).toEqual([false, true]);
});

it("desfaz vínculos e decisões quando a pessoa ou a modalidade muda", () => {
  const dupla = modalidade(2);
  let rascunho = rascunhoVazio(dupla);
  expect([rascunhoEmUso(rascunho), rascunho.integrantes.length, rascunho.metodo]).toEqual([false, 2, null]);
  rascunho = trocarIntegrante(trocarIntegrante(rascunho, 0, pessoa(ANA, "Ana")), 1, pessoa(BENTO, "Bento"));
  rascunho = { ...trocarParceria(rascunho, BENTO, { cpf: ANA, nome: "Ana" }), conferencias: { [ANA]: "MANTER_CADASTRO" }, creditos: [v7()], metodo: "PIX" };
  expect(consultaBalcaoSchema.parse(consultaDo(rascunho, dupla, DATA_INICIO).corpo)).toMatchObject({ cavalos_compartilhados: [{ cpf: BENTO, com_cpf: ANA }], conferencias: [{ cpf: ANA, decisao: "MANTER_CADASTRO" }] });
  // Corrigir o nome derruba só a decisão sobre o cadastro. Trocar a pessoa derruba também o cavalo e o crédito.
  expect(trocarIntegrante(rascunho, 0, pessoa(ANA, "Ana Prates"))).toMatchObject({ conferencias: {}, parcerias: [{ cpf: BENTO }], creditos: [expect.any(String)] });
  expect(trocarIntegrante(rascunho, 0, pessoa(CAIO, "Caio"))).toMatchObject({ conferencias: {}, parcerias: [], creditos: [] });
  const individual = trocarModalidade(rascunho, modalidade(1, [categoria()]));
  expect(individual).toMatchObject({ integrantes: [{ cpf: ANA }], parcerias: [], creditos: [], metodo: "PIX" }); expect(individual.categoriaId).not.toBe("");
  expect(trocarParceria(rascunho, BENTO, null).parcerias).toEqual([]);
});

it("grava exatamente a equipe e o valor da prévia, com identificador novo a cada pedido", () => {
  const prova = modalidade(1), turnoId = v7(), credito = v7();
  const base: Rascunho = { ...trocarIntegrante(rascunhoVazio(prova), 0, pessoa(ANA, "Ana")), metodo: "DINHEIRO" };
  const pedir = (rascunho: Rascunho, dados = previa()) => montarPedido({ rodeio, dispositivo: "balcao-1", turnoId, rascunho, consulta: consultaDo(rascunho, prova, DATA_INICIO).corpo ?? {}, previa: dados });
  const pedido = pedir(base);
  expect(inscricaoBalcaoSchema.parse(pedido.corpo)).toMatchObject({ valor_previsto_centavos: 12_000, metodo: "DINHEIRO", sessao_caixa_id: turnoId, membros: [{ cpf: ANA }] });
  expect(pedido).toMatchObject({ caminho: `/api/v1/rodeios/${rodeio}/inscricoes/turbo`, descricao: "inscrição de Ana" });
  expect(pedir(base).corpo.client_mutation_id).not.toBe(pedido.corpo.client_mutation_id);
  // Crédito que cobre tudo dispensa a forma de pagamento, mesmo que ela tenha sido marcada antes.
  const comCredito = pedir({ ...base, creditos: [credito] }, previa({ creditos: [{ id: credito, titular: "Ana", valor_centavos: 15_000 }] }));
  expect(comCredito.corpo).toMatchObject({ creditos: [credito] }); expect(comCredito.corpo).not.toHaveProperty("metodo"); expect(inscricaoBalcaoSchema.safeParse(comCredito.corpo).success).toBe(true);
  // O aceite do descanso só viaja quando a prévia ainda pede por ele.
  expect(pedir({ ...base, aceitouDescanso: true }).corpo).not.toHaveProperty("aceitar_descanso_reduzido");
  const codigo = pedir({ ...rascunhoVazio(prova), origem: { tipo: "PRE_FILA", codigo: "A7K2" }, metodo: "PIX" });
  expect(inscricaoBalcaoSchema.parse(codigo.corpo)).toMatchObject({ codigo_curto: "A7K2" });
  const inscricao_id = v7(), recompra = pedir({ ...rascunhoVazio(prova), origem: { tipo: "RECOMPRA", inscricao_id, codigo: "SEC-0001" }, metodo: "PIX" }, previa({ tipo: "RECOMPRA" }));
  expect(recompra).toMatchObject({ caminho: `/api/v1/rodeios/${rodeio}/inscricoes/${inscricao_id}/recompra`, descricao: "recompra de Ana" }); expect(recompraBalcaoSchema.safeParse(recompra.corpo).success).toBe(true);
});

it("separa a recusa do Hub da falta de resposta", async () => {
  const inscricao_id = v7(), recebidos: string[] = [];
  let resposta: { status: number; corpo: string | null } = { status: 201, corpo: JSON.stringify({ inscricao_id, codigo_formacao: "SEC-0001", posicao: null }) };
  const servidor = createServer((pedido, saida) => {
    let corpo = ""; pedido.on("data", (parte) => { corpo += String(parte); });
    pedido.on("end", () => { recebidos.push(corpo); if (resposta.corpo === null) { pedido.socket.destroy(); return; } saida.writeHead(resposta.status, { "content-type": "application/json" }).end(resposta.corpo); });
  });
  await new Promise<void>((resolve) => servidor.listen(0, "127.0.0.1", resolve));
  const endereco = servidor.address();
  if (!endereco || typeof endereco === "string") throw new Error("Servidor de teste indisponível.");
  const pedido = montarPedido({ rodeio, dispositivo: "balcao-1", turnoId: v7(), rascunho: { ...rascunhoVazio(), metodo: "PIX", origem: { tipo: "PRE_FILA", codigo: "A7K2" } }, consulta: { codigo_curto: "A7K2" }, previa: previa() });
  const enviar = () => enviarAoHub(pedido, "sessao", `http://127.0.0.1:${endereco.port}`);
  try {
    expect(await enviar()).toEqual({ tipo: "CONFIRMADO", dados: { inscricao_id, codigo_formacao: "SEC-0001", posicao: null } });
    const conferir = [{ cpf: ANA, nome: "Ana", campos: ["nome"] }];
    resposta = { status: 409, corpo: JSON.stringify({ erro: "Confira o cadastro.", conferir }) };
    expect(await enviar()).toEqual({ tipo: "RECUSADO", status: 409, mensagem: "Confira o cadastro.", conferir, campos: [] });
    const campos = [{ caminho: "modalidade.nome", mensagem: "Informe o nome." }];
    resposta = { status: 422, corpo: JSON.stringify({ erro: "Confira os dados do cadastro.", campos }) };
    expect(await enviar()).toEqual({ tipo: "RECUSADO", status: 422, mensagem: "Confira os dados do cadastro.", conferir: [], campos });
    resposta = { status: 422, corpo: JSON.stringify({ erro: "Dados inválidos." }) };
    expect(await enviar()).toMatchObject({ tipo: "RECUSADO", status: 422, conferir: [] });
    // Em nenhum destes casos se sabe se gravou: a tela precisa repetir o mesmo pedido, nunca criar outro.
    for (const duvida of [{ status: 503, corpo: JSON.stringify({ erro: "Banco ocupado." }) }, { status: 429, corpo: "{}" }, { status: 200, corpo: "{}" }, { status: 201, corpo: "pela metade" }, { status: 0, corpo: null }]) { resposta = duvida; expect((await enviar()).tipo).toBe("INCERTO"); }
    expect(new Set(recebidos).size).toBe(1);
    // O pedido assinado é barrado pelo limite antes de gravar: repetir sozinho só gastaria as tentativas da pessoa.
    const assinado = { ...pedido, comPin: true }, assinar = () => enviarAoHub(assinado, "sessao", `http://127.0.0.1:${endereco.port}`);
    // Quanto esperar quem sabe é o serviço: a mensagem dele chega inteira a quem assina.
    const espera = "Foram muitos PINs errados. Espere 12 minutos e tente de novo, ou peça a assinatura de outra pessoa da comissão.";
    resposta = { status: 429, corpo: JSON.stringify({ erro: espera }) };
    expect(await assinar()).toEqual({ tipo: "RECUSADO", status: 429, mensagem: espera, conferir: [], campos: [] });
    for (const duvida of [{ status: 503, corpo: JSON.stringify({ erro: "Banco ocupado." }) }, { status: 0, corpo: null }]) { resposta = duvida; expect((await assinar()).tipo).toBe("INCERTO"); }
    resposta = { status: 200, corpo: "{}" };
    expect(await enviarAoHub(pedido, "sessao", `http://127.0.0.1:${endereco.port}`, undefined, "NUVEM")).toEqual({ tipo: "INCERTO", mensagem: "A resposta do serviço chegou incompleta." });
  } finally { servidor.closeAllConnections(); await new Promise<void>((resolve) => servidor.close(() => resolve())); }
  expect(await enviar()).toEqual({ tipo: "INCERTO", mensagem: "O Hub não respondeu." });
});
