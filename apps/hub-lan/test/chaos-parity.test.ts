import { createHash, createHmac, randomInt } from "node:crypto";
import { computadorParqueSchema, estadoJuradoSchema, fechamentoFinanceiroSchema, pendenciaOnlineSchema, previaHomologacaoSchema, TERMO_INSCRICAO, TERMO_RESPONSAVEL } from "@gestao-campeira/contracts";
import type { FechamentoFinanceiro, ModalidadeCadastro } from "@gestao-campeira/contracts";
import { audit_logs, competidores, inscricoes, julgamentos, openDatabase, rodeios, sessoes_caixa, transacoes_financeiras } from "@gestao-campeira/db";
import { and, eq, inArray } from "drizzle-orm";
import { v7 } from "uuid";
import { expect, it, vi } from "vitest";
import { z } from "zod";
import { C1, RODEIO, SLUG, subirHub, VP } from "./apoio-hub.js";
import type { Nuvem } from "./apoio-hub.js";
import { CORTES, ligarInternet } from "./internet-de-teste.js";
import type { Corte, Queda } from "./internet-de-teste.js";
import { compararBancos, compararComputadores, conferirIntegridade, lerTabela } from "./paridade.js";

/*
 * Cenário 1 da SPEC (seção 10): 300 inscrições, 1.200 julgamentos em duas canchas ao mesmo tempo e 10 quedas de internet no meio do envio.
 * No fim, o banco do Hub e o da nuvem têm de contar a mesma história, linha por linha, e as duas têm de bater com a conta feita aqui, à parte.
 * Depois disso o computador do parque se perde, e outro refaz o banco inteiro a partir do que a nuvem guardou.
 * Tudo o que é sorteado depende só da semente, que aparece no nome do teste. Para repetir uma falha: CAOS_SEMENTE=<número> pnpm test:chaos.
 */
const SEMENTE = z.coerce.number().int().positive().parse(process.env.CAOS_SEMENTE ?? randomInt(1, 2 ** 31));
/** Sorteio entre 0 e 1 que depende da semente e do nome do que se sorteia, nunca da ordem em que as coisas acontecem. */
const sorte = (...chave: readonly (string | number)[]) => createHash("sha256").update([SEMENTE, ...chave].join("|")).digest().readUInt32BE(0) / 2 ** 32;
const sortearInteiro = (de: number, ate: number, ...chave: readonly (string | number)[]) => de + Math.floor(sorte(...chave) * (ate - de + 1));
const embaralhar = <T>(itens: readonly T[], nome: string) => itens.map((item, indice) => ({ item, peso: sorte(nome, indice) })).sort((a, b) => a.peso - b.peso).map(({ item }) => item);
const pausa = (ms: number) => new Promise<void>((resolve) => { setTimeout(resolve, ms); });

/** Espera até outro programa estar no meio de uma gravação neste banco. */
async function gravandoAgora(url: string): Promise<void> {
  const { client } = await openDatabase({ url });
  try {
    await client.execute("PRAGMA busy_timeout = 0");
    await vi.waitFor(async () => {
      const livre = await client.execute("BEGIN IMMEDIATE").then(() => true, () => false);
      if (livre) await client.execute("ROLLBACK");
      expect(livre).toBe(false);
    }, { timeout: 60_000, interval: 10 });
  } finally { client.close(); }
}

const QUEDAS = 10, ULTIMO_LIMIAR = 1400, RASCUNHO = "018f7f11-0000-7000-8000-000000000003";
function sortearQuedas(): Queda[] {
  const seqs = new Set<number>();
  for (let i = 0; seqs.size < QUEDAS; i++) seqs.add(sortearInteiro(1, ULTIMO_LIMIAR, "queda", i));
  const cortes: Corte[] = embaralhar([...CORTES, ...CORTES.filter((corte) => corte !== "SILENCIO"), "ANTES_DE_ENVIAR"], "corte");
  return [...seqs].map((seq, i) => ({ seq, corte: z.enum(CORTES).parse(cortes[i]), fora_ms: sortearInteiro(300, 1500, "fora", i) }));
}

const SEGREDO_WEBHOOK = "segredo-do-sandbox-exclusivo-do-teste-de-caos", PORTAL = "https://rodeio.example";
const PINS = { patrao: "111111", diretor: "222222", juizChefe: "333333", juizC1: "444444", juizVP: "444445", narrador: "555555", secretaria: "666666" } as const;
type Conta = keyof typeof PINS;

const NOMES_PROVA = ["DUPLA", "INDIVIDUAL", "VACA"] as const;
type Prova = typeof NOMES_PROVA[number];
type Regras = { nome: string; cancha: string; tamanho: number; voltas: number; armadas: number; online: number; balcao: number; forcas: readonly (readonly [string, number, number])[] };
/** 60 × 2 × 2 + 120 × 1 × 3 na cancha principal e 120 × 5 na da vaca parada: 600 armadas em cada uma. */
const PROVAS: Readonly<Record<Prova, Regras & { equipes: number }>> = {
  DUPLA: { nome: "Laço Dupla do Caos", equipes: 60, cancha: C1, tamanho: 2, voltas: 2, armadas: 1, online: 23100, balcao: 25300, forcas: [["A", 4, 4], ["B", 3, 3], ["C", 1, 2]] },
  INDIVIDUAL: { nome: "Laço Individual do Caos", equipes: 120, cancha: C1, tamanho: 1, voltas: 3, armadas: 1, online: 9700, balcao: 11900, forcas: [["A", 3, 3], ["B", 2, 2], ["C", 1, 1]] },
  VACA: { nome: "Vaca Parada do Caos", equipes: 120, cancha: VP, tamanho: 1, voltas: 1, armadas: 5, online: 3700, balcao: 4300, forcas: [["A", 5, 5], ["B", 3, 4], ["C", 1, 2]] },
};
const ARMADAS = NOMES_PROVA.reduce((total, prova) => { const { equipes, tamanho, voltas, armadas } = PROVAS[prova]; return total + equipes * tamanho * voltas * armadas; }, 0);
const cadastro = (prova: Prova): ModalidadeCadastro => {
  const { nome, cancha, tamanho, voltas, armadas, online, balcao, forcas } = PROVAS[prova], infantil = prova === "VACA";
  return { nome, cancha_padrao_id: cancha, tipo_motor: infantil ? "VACA_PARADA" : "TIRO_DE_LACO", tamanho_equipe: tamanho, valor_online_centavos: online, valor_balcao_centavos: balcao, permite_recompra: 0, max_recompras: 0, valor_recompra_centavos: null,
    permite_inscricao_porteira_aberta: infantil ? 1 : 0, intervalo_minimo_descanso: infantil ? 0 : 2, ordem_exibicao: 50 + NOMES_PROVA.indexOf(prova),
    regras: { modo_avaliacao: "ACUMULATIVO_FORCAS", armadas_por_volta: armadas, voltas_classificatorias: voltas, forcas: forcas.map(([forca, min_armadas, max_armadas]) => ({ nome: forca, min_armadas, max_armadas })),
      desempate: "MATA_MATA_MORTE_SUBITA", permite_acordo_racha: true, premiacao: { tipo: "VALOR_FIXO", valores_fixos_centavos: { "1": 100000, "2": 50000 } } },
    categorias: infantil ? [{ nome: "Piá e Prendinha", idade_min: null, idade_max: 12, genero: null, exige_responsavel_menor: 1, distancia_raia_metros: null, valor_override_centavos: null }] : [], lotes: [] };
};

function gerarCpf(numero: number): string {
  const digito = (valor: string) => { const resto = ([...valor].reduce((soma, d, i) => soma + Number(d) * (valor.length + 1 - i), 0) * 10) % 11; return resto === 10 ? 0 : resto; };
  const base = `920${String(numero).padStart(6, "0")}`, primeiro = base + digito(base);
  return primeiro + digito(primeiro);
}
const NOMES = ["Ivo", "Nair", "Darci", "Zilá", "Ademar", "Iracema", "Setembrino", "Conceição", "Olmiro", "Jandira", "Valdemar", "Eloá"], SOBRENOMES = ["Brizola", "d'Ávila", "Fagundes", "Gonçalves", "Nuñez", "Paixão", "Rillo", "Saldanha", "Vargas", "Weissheimer"];
const nomeDe = (numero: number) => `${NOMES[numero % NOMES.length]} ${SOBRENOMES[Math.floor(numero / NOMES.length) % SOBRENOMES.length]} ${SOBRENOMES[(numero * 7) % SOBRENOMES.length]}`;
const adulto = (numero: number) => ({ cpf: gerarCpf(numero), nome: nomeDe(numero), data_nascimento: `${1970 + numero % 30}-0${1 + numero % 9}-15`, genero: numero % 2 ? "F" as const : "M" as const, nome_cavalo_opcional: `Pingo ${numero}` });
const crianca = (numero: number, anoDoRodeio: number, consentimento_lgpd_em: string) => ({ cpf: gerarCpf(numero), nome: nomeDe(numero), data_nascimento: `${anoDoRodeio - 6 - numero % 5}-01-10`, genero: numero % 2 ? "F" as const : "M" as const,
  consentimento: { responsavel_legal_nome: nomeDe(numero + 500), responsavel_legal_cpf: gerarCpf(numero + 500), responsavel_legal_telefone: "55999990000", consentimento_lgpd_em, consentimento_lgpd_versao: TERMO_RESPONSAVEL.versao, mascarar_nome_publico: numero % 3 ? 0 as const : 1 as const } });
type Membro = ReturnType<typeof adulto> | ReturnType<typeof crianca>;

type Origem = "ONLINE" | "ONLINE_TARDIO" | "PRE_FILA_ANTES" | "PRE_FILA_DURANTE" | "BALCAO";
const METODOS = ["DINHEIRO", "PIX", "CARTAO_CREDITO", "CARTAO_DEBITO"] as const;
type Equipe = { prova: Prova; indice: number; membros: Membro[]; origem: Origem; inscricao_id?: string; codigo_curto?: string; compra?: { transacao_id: string; valor: number; da_entidade: number }; balcao?: { metodo: typeof METODOS[number]; valor: number; sessao_id: string } };
/** Quantas equipes de cada prova chegam por cada caminho; as demais são digitadas no balcão. A ordem é sorteada. */
const CAMINHOS: Readonly<Record<Prova, readonly (readonly [Origem, number])[]>> = {
  DUPLA: [["ONLINE", 6], ["ONLINE_TARDIO", 2], ["PRE_FILA_ANTES", 4]],
  INDIVIDUAL: [["ONLINE", 6], ["ONLINE_TARDIO", 2], ["PRE_FILA_ANTES", 3], ["PRE_FILA_DURANTE", 6]],
  VACA: [["ONLINE", 6], ["ONLINE_TARDIO", 1], ["PRE_FILA_ANTES", 4], ["PRE_FILA_DURANTE", 5]],
};
/** Crianças que chegam com a vaca parada correndo e entram pela porteira aberta. */
const ENCAIXES = 20;
/** Laçadores que outra entidade já tinha cadastrado na nuvem, sem o Hub saber: um com a ficha igual à do balcão, um com ela incompleta, um com outro nome e nascimento, e um que não vem. */
const JA_NA_NUVEM = { igual: 101, incompleto: 102, divergente: 103, ausente: 950 } as const;
const outraEntidade = Object.values(JA_NA_NUVEM);

const idDe = <C extends string>(campo: C) => z.object({ [campo]: z.string() }).transform((dados) => z.string().parse(dados[campo]));

it(`cenário 1: 300 inscrições, ${ARMADAS} armadas em duas canchas e ${QUEDAS} quedas de internet terminam com o Hub e a nuvem iguais (semente ${SEMENTE})`, async () => {
  expect(ARMADAS).toBe(1200);
  const quedas = sortearQuedas();
  let internet: Awaited<ReturnType<typeof ligarInternet>> | undefined;
  const provas = new Map<Prova, { modalidade_id: string; categoria_id?: string }>();
  const equipes: Equipe[] = [];
  const nuncaPagas: string[] = [];
  let aparelhosDoPublico = 0;
  /** Cada visitante do portal chega de um endereço próprio, como na internet de verdade. */
  const publico = (cloud: Nuvem, caminho: string, payload: object) => cloud.inject({ method: "POST", url: `/api/v1/publico/rodeios/${SLUG}/${caminho}`, payload, remoteAddress: `203.0.113.${1 + aparelhosDoPublico++ % 250}` });
  const daProva = (prova: Prova) => { const dados = provas.get(prova); if (!dados) throw new Error(`Prova ausente: ${prova}`); return dados; };
  const equipesDe = (prova: Prova, ...origens: Origem[]) => equipes.filter((equipe) => equipe.prova === prova && (!origens.length || origens.includes(equipe.origem)));

  async function comprar(cloud: Nuvem, equipe: Pick<Equipe, "prova" | "membros">) {
    const [pagador] = equipe.membros;
    if (!pagador) throw new Error("Equipe sem laçador.");
    const resposta = await publico(cloud, "checkout", { client_mutation_id: v7(), ...daProva(equipe.prova), membros: equipe.membros, metodo: "PIX", pagador: { nome: pagador.nome, cpf: gerarCpf(998) }, termo_aceite_versao: TERMO_INSCRICAO.versao, ciente_sem_reembolso: true });
    expect(resposta.statusCode, resposta.body).toBe(201);
    return z.object({ inscricao_id: z.string(), valor_inscricao_centavos: z.number(), valor_total_centavos: z.number() }).parse(resposta.json());
  }
  async function avisarPagamento(cloud: Nuvem, { transacao_id, valor }: { transacao_id: string; valor: number }): Promise<string> {
    const corpo = JSON.stringify({ id: `evt_${v7()}`, sentido: "PAGO", gateway_payment_id: `sbx_${transacao_id}`, valor_centavos: valor, liquido_centavos: valor - 199 });
    const resposta = await cloud.inject({ method: "POST", url: "/api/v1/financeiro/webhooks/sandbox", headers: { "content-type": "application/json", "x-sandbox-assinatura": createHmac("sha256", SEGREDO_WEBHOOK).update(corpo).digest("hex") }, payload: corpo });
    expect(resposta.statusCode, resposta.body).toBe(200);
    return z.object({ situacao: z.string() }).parse(resposta.json()).situacao;
  }
  async function pedirCodigo(cloud: Nuvem, equipe: Equipe): Promise<void> {
    const resposta = await publico(cloud, "pre-fila", { client_mutation_id: v7(), ...daProva(equipe.prova), membros: equipe.membros, termo_aceite_versao: TERMO_INSCRICAO.versao });
    expect(resposta.statusCode, resposta.body).toBe(201);
    equipe.codigo_curto = z.object({ codigo_curto: z.string().length(4) }).parse(resposta.json()).codigo_curto;
  }

  const hub = await subirHub({
    contas: PINS,
    variaveis: { SYNC_PUSH_INTERVAL_MS: "500", PUBLIC_PORTAL_URL: PORTAL },
    nuvem: { portalUrl: PORTAL, pagamentos: [{ provedor: "SANDBOX", segredoWebhook: SEGREDO_WEBHOOK, taxas: { pix: { fixoCentavos: 199, percentualBps: 0 }, cartao: { fixoCentavos: 49, percentualBps: 299 } } }] },
    intermediario: async (origemNuvem) => { internet = await ligarInternet(origemNuvem, quedas); return internet; },
    // As semanas antes do rodeio, na nuvem: o patrão cadastra as provas e o público compra e gera código pelo celular.
    antesDoInicio: async (cloud, tokenPatrao, db) => {
      for (const prova of NOMES_PROVA) {
        const resposta = await cloud.inject({ method: "POST", url: `/api/v1/rodeios/${RODEIO}/modalidades`, headers: { authorization: `Bearer ${tokenPatrao}` }, payload: { client_mutation_id: v7(), modalidade: cadastro(prova) } });
        expect(resposta.statusCode, resposta.body).toBe(201);
        const { modalidade } = z.object({ modalidade: z.object({ id: z.string(), categorias: z.array(z.object({ id: z.string() })) }) }).parse(resposta.json());
        provas.set(prova, { modalidade_id: modalidade.id, ...(modalidade.categorias[0] ? { categoria_id: modalidade.categorias[0].id } : {}) });
      }
      const [rodeio] = await db.select({ inicio: rodeios.data_inicio }).from(rodeios).where(eq(rodeios.id, RODEIO));
      if (!rodeio) throw new Error("Rodeio ausente.");
      const agora = new Date().toISOString(), ano = Number(rodeio.inicio.slice(0, 4));
      for (const prova of NOMES_PROVA) {
        const caminhos = embaralhar(CAMINHOS[prova].flatMap(([origem, quantas]) => Array.from({ length: quantas }, () => origem)).concat(Array.from({ length: PROVAS[prova].equipes }, (): Origem => "BALCAO")).slice(0, PROVAS[prova].equipes), `caminho-${prova}`);
        // Quem a nuvem já conhecia de outra entidade precisa chegar pelo balcão: é ali que o Hub cadastra a pessoa sem saber disso.
        for (const [indice, sorteado] of caminhos.entries()) {
          const numeros = prova === "DUPLA" ? [indice * 2, indice * 2 + 1] : prova === "INDIVIDUAL" ? [indice] : [200 + indice];
          equipes.push({ prova, indice, origem: numeros.some((numero) => outraEntidade.some((conhecido) => conhecido === numero)) ? "BALCAO" : sorteado, membros: numeros.map((numero) => prova === "VACA" ? crianca(numero, ano, agora) : adulto(numero)) });
        }
      }
      const jaCadastrado = (numero: number, ajuste: Partial<typeof competidores.$inferInsert> = {}) => {
        const { nome_cavalo_opcional: _, ...pessoa } = adulto(numero);
        return { id: v7(), ...pessoa, ...ajuste, created_at: "2025-03-01T12:00:00.000Z", updated_at: "2025-03-01T12:00:00.000Z" };
      };
      await db.insert(competidores).values([jaCadastrado(JA_NA_NUVEM.igual), jaCadastrado(JA_NA_NUVEM.incompleto, { data_nascimento: null, genero: null }),
        jaCadastrado(JA_NA_NUVEM.divergente, { nome: "Gumercindo Saldanha", data_nascimento: "1969-12-31", telefone_whatsapp: "55988887777" }), jaCadastrado(JA_NA_NUVEM.ausente)]);
      for (const equipe of equipes.filter(({ origem }) => origem === "ONLINE" || origem === "ONLINE_TARDIO")) {
        const compra = await comprar(cloud, equipe);
        expect(compra.valor_inscricao_centavos).toBe(PROVAS[equipe.prova].online);
        const [transacao] = await db.select().from(transacoes_financeiras).where(eq(transacoes_financeiras.inscricao_id, compra.inscricao_id));
        if (!transacao) throw new Error("Cobrança ausente.");
        equipe.inscricao_id = compra.inscricao_id;
        equipe.compra = { transacao_id: transacao.id, valor: compra.valor_total_centavos, da_entidade: compra.valor_inscricao_centavos };
        if (equipe.origem === "ONLINE") expect(await avisarPagamento(cloud, equipe.compra)).toBe("APLICADO");
      }
      for (const numero of [901, 902, 903]) nuncaPagas.push((await comprar(cloud, { prova: "INDIVIDUAL", membros: [adulto(numero)] })).inscricao_id);
      for (const equipe of equipes.filter(({ origem }) => origem === "PRE_FILA_ANTES")) await pedirCodigo(cloud, equipe);
    },
  });
  try {
    const { cloud, noBancoDoHub, nuvem, tokenNuvem } = hub;
    if (!internet) throw new Error("A internet de teste não subiu.");
    const rede = internet;
    /** O que o próprio teste fez, para conferir os dois bancos contra uma conta que não saiu de nenhum deles. */
    const feito = { validas: 0, refugos: 0, desfeitas: 0, revisadas: 0, reenvios: 0, encaixes: 0, pulos: 0, repeticoesPorQueda: 0 };

    /** O aparelho insiste no mesmo pedido, com o mesmo identificador, até o Hub responder. É o que as telas fazem quando a rede ou o Hub somem. */
    async function insistir(conta: Conta, metodo: "GET" | "POST", caminho: string, corpo?: object) {
      const limite = Date.now() + 90_000;
      for (;;) {
        const resposta = await hub.chamar(conta, metodo, caminho, corpo).catch((erro: unknown) => { if (Date.now() > limite) throw erro; return null; });
        if (resposta && (resposta.status !== 503 || Date.now() > limite)) return resposta;
        feito.repeticoesPorQueda++;
        await pausa(100);
      }
    }
    const pedidos = new Map<Conta, number>();
    async function mandar(conta: Conta, caminho: string, corpo: object, esperado: number): Promise<unknown> {
      const numero = (pedidos.get(conta) ?? 0) + 1;
      pedidos.set(conta, numero);
      const completo = { client_mutation_id: v7(), ...corpo };
      const resposta = await insistir(conta, "POST", caminho, completo);
      expect(resposta.status, `${caminho}: ${JSON.stringify(resposta.dados)}`).toBe(esperado);
      // De vez em quando a confirmação se perde e o aparelho manda de novo o que já foi gravado.
      if (sorte("reenvio", conta, numero) < 0.03) {
        feito.reenvios++;
        const repetida = await insistir(conta, "POST", caminho, completo);
        expect(repetida.status).toBe(esperado);
        expect(repetida.dados).toEqual(resposta.dados);
      }
      return resposta.dados;
    }

    // ---- Secretaria ----
    const FUNDO = 20000, caixa = { esperado: 0, sessao_id: "" };
    const abrirCaixa = async () => {
      caixa.sessao_id = idDe("sessao_id").parse(await mandar("secretaria", "financeiro/caixa/abrir", { rodeio_id: RODEIO, device_id: "balcao", saldo_inicial_centavos: FUNDO }, 201));
      caixa.esperado = FUNDO;
    };
    const fecharCaixa = () => mandar("secretaria", `financeiro/caixa/${caixa.sessao_id}/fechar`, { device_id: "balcao", saldo_declarado_centavos: caixa.esperado }, 200);
    async function inscreverNoBalcao(equipe: Equipe): Promise<void> {
      const { codigo_curto } = equipe;
      if (equipe.origem === "PRE_FILA_DURANTE" && !codigo_curto) { await pedirCodigo(cloud, equipe); return inscreverNoBalcao(equipe); }
      // O código gerado no celular chega ao Hub pela mesma internet que está caindo.
      if (codigo_curto) await vi.waitFor(async () => { expect((await insistir("secretaria", "GET", `rodeios/${RODEIO}/pre-fila/${codigo_curto}`)).status).toBe(200); }, { timeout: 60_000, interval: 2100 });
      const metodo = z.enum(METODOS).parse(METODOS[sortearInteiro(0, METODOS.length - 1, "metodo", equipe.prova, equipe.indice)]), valor = PROVAS[equipe.prova].balcao;
      equipe.inscricao_id = idDe("inscricao_id").parse(await mandar("secretaria", `rodeios/${RODEIO}/inscricoes/turbo`, {
        ...(codigo_curto ? { codigo_curto } : { ...daProva(equipe.prova), membros: equipe.membros }), sessao_caixa_id: caixa.sessao_id, device_id: "balcao", metodo, valor_previsto_centavos: valor }, 201));
      equipe.balcao = { metodo, valor, sessao_id: caixa.sessao_id };
      if (metodo === "DINHEIRO") caixa.esperado += valor;
    }

    // ---- Canchas ----
    const cpfs = new Map<string, string>();
    async function cpfDe(competidorId: string): Promise<string> {
      if (!cpfs.has(competidorId)) for (const { id, cpf } of await noBancoDoHub((db) => db.select({ id: competidores.id, cpf: competidores.cpf }).from(competidores))) cpfs.set(id, cpf);
      return z.string().parse(cpfs.get(competidorId));
    }
    /** O que cada laçador faz em cada armada já está decidido pela semente antes de o Hub sortear a ordem. */
    const acerta = (prova: Prova, cpf: string, volta: number, armada: number) => sorte("armada", prova, cpf, volta, armada) < 0.45 + 0.5 * sorte("mao", cpf);
    const positivasDe = ({ prova, membros }: Equipe) => membros.reduce((soma, { cpf }) => soma + Array.from({ length: PROVAS[prova].voltas * PROVAS[prova].armadas }, (_, i) => acerta(prova, cpf, 1 + Math.floor(i / PROVAS[prova].armadas), 1 + i % PROVAS[prova].armadas)).filter(Boolean).length, 0);
    const forcaDe = (equipe: Equipe) => { const positivas = positivasDe(equipe); return PROVAS[equipe.prova].forcas.find(([, minimo, maximo]) => positivas >= minimo && positivas <= maximo)?.[0] ?? null; };

    /** Armadas em que o jurado erra o dedo e o juiz chefe corrige com PIN. O Hub aceita cinco assinaturas por minuto de cada aparelho. */
    const comRevisao = new Set(Array.from({ length: 4 }, (_, i) => sortearInteiro(1 + i * 140, 120 + i * 140, "revisao", i)));
    const lancadas: Record<string, number> = { [C1]: 0, [VP]: 0 };
    const revisar = async (cancha: string, julgamento_id: string, resultado_binario: string) => {
      await mandar("juizChefe", `canchas/${cancha}/julgamentos/${julgamento_id}/revisar`, { device_id: "mesa", pin: PINS.juizChefe, motivo: "Jurado tocou no botão errado", resultado_binario }, 200);
      feito.revisadas++;
    };
    async function correrVolta({ prova, conta, volta_id, numero, equipes: esperadas }: { prova: Prova; conta: Conta; volta_id: string; numero: number; equipes: number }): Promise<void> {
      const { cancha } = PROVAS[prova], validas = new Map<string, number>(), refugou = new Set<string>();
      const pular = numero === 1 && prova !== "INDIVIDUAL" ? sortearInteiro(5, 40, "pulo", prova) : 0;
      let vistas = 0, ultima = "", pulou = false;
      const chamarFila = (caminho: string, corpo: object) => mandar("narrador", `canchas/${cancha}/${caminho}`, { device_id: "cockpit", ...corpo }, 200);
      for (;;) {
        const resposta = await insistir(conta, "GET", `canchas/${cancha}/estado-jurado`);
        expect(resposta.status, JSON.stringify(resposta.dados)).toBe(200);
        const { fila, volta } = estadoJuradoSchema.parse(resposta.dados);
        expect(volta?.id).toBe(volta_id);
        const brete = fila.find(({ status }) => status === "NA_BRETE");
        if (!brete) {
          const pulada = fila.find(({ status }) => status === "PULADO");
          if (fila.some(({ status }) => status === "AGUARDANDO")) await chamarFila("chamar-proximo", {});
          else if (pulada) await chamarFila("rechamar", { volta_id, inscricao_id: pulada.inscricao_id, motivo: "A equipe chegou à porteira" });
          else if (fila.length === esperadas) return;
          else await pausa(50);
          continue;
        }
        if (brete.inscricao_id !== ultima) { vistas++; ultima = brete.inscricao_id; }
        if (vistas === pular && !pulou && !brete.armadas.length) {
          pulou = true; feito.pulos++;
          await chamarFila("pular", { volta_id, inscricao_id: brete.inscricao_id, motivo: "A equipe não estava na porteira" });
          continue;
        }
        if (!brete.ponteiro) throw new Error("Equipe na brete sem laçador da vez.");
        const { competidor_id, numero_tentativa } = brete.ponteiro, chave = `${brete.inscricao_id}|${competidor_id}`, cpf = await cpfDe(competidor_id), armada = (validas.get(chave) ?? 0) + 1;
        const certo = acerta(prova, cpf, numero, armada) ? "POSITIVA" : "NEGATIVA", errado = certo === "POSITIVA" ? "NEGATIVA" : "POSITIVA";
        const lancar = async (resultado_binario: string) => {
          const dados = z.object({ julgamento_id: z.string(), conflito: z.literal(false) }).parse(await mandar(conta, `canchas/${cancha}/julgamentos`, { device_id: `tablet-${conta}`, occurred_at: new Date().toISOString(), volta_id, inscricao_id: brete.inscricao_id, competidor_id, numero_tentativa, resultado_binario }, 201));
          return dados.julgamento_id;
        };
        if (!refugou.has(`${chave}|${armada}`) && sorte("refugo", prova, cpf, numero, armada) < 0.03) {
          refugou.add(`${chave}|${armada}`); feito.refugos++;
          await lancar("REPETICAO");
          continue;
        }
        if (sorte("desfazer", prova, cpf, numero, armada) < 0.02 && !refugou.has(`${chave}|${armada}|desfeita`)) {
          refugou.add(`${chave}|${armada}|desfeita`);
          const julgamento_id = await lancar(errado);
          const desfeito = await insistir(conta, "POST", `canchas/${cancha}/julgamentos/${julgamento_id}/desfazer`, { client_mutation_id: v7(), device_id: `tablet-${conta}` });
          if (desfeito.status === 200) { feito.desfeitas++; continue; }
          // O Hub caiu entre o toque errado e o desfazer, e os cinco segundos passaram: aí quem corrige é o juiz chefe.
          expect(desfeito.status, JSON.stringify(desfeito.dados)).toBe(409);
          await revisar(cancha, julgamento_id, certo);
        } else if (cancha === C1 && comRevisao.has((lancadas[cancha] ?? 0) + 1)) await revisar(cancha, await lancar(errado), certo);
        else await lancar(certo);
        validas.set(chave, armada); feito.validas++;
        lancadas[cancha] = (lancadas[cancha] ?? 0) + 1;
      }
    }
    async function correrProva(prova: Prova, conta: Conta, assina: "juizChefe" | "diretor", aoSortear?: () => void): Promise<void> {
      const { cancha, voltas } = PROVAS[prova], motivo = "Súmula conferida pela comissão";
      let proxima: string | undefined;
      for (let numero = 1; numero <= voltas; numero++) {
        const ordem = z.object({ volta_id: z.string(), quantidade: z.number() }).parse(await mandar("diretor", `modalidades/${daProva(prova).modalidade_id}/voltas/gerar-ordem`, { cancha_id: cancha, device_id: "diretor", ...(proxima ? { volta_id: proxima } : {}) }, 201));
        if (numero === 1) aoSortear?.();
        await correrVolta({ prova, conta, volta_id: ordem.volta_id, numero, equipes: PROVAS[prova].equipes });
        const { versao, pronta_para_conferencia } = previaHomologacaoSchema.parse((await insistir(assina, "GET", `canchas/${cancha}/voltas/${ordem.volta_id}/previa-homologacao`)).dados);
        expect(pronta_para_conferencia).toBe(true);
        const ultima = numero === voltas;
        const assinada = z.object({ proxima_volta_id: z.string(), finais: z.array(z.object({ forca: z.string() })).optional() }).parse(await mandar(assina, `canchas/${cancha}/voltas/${ordem.volta_id}/homologar`,
          { device_id: "mesa", pin: PINS[assina], motivo, versao_previa: versao, ...(ultima ? { confirmar_sem_forca: true } : {}) }, 200));
        if (ultima) expect(assinada.finais?.map(({ forca }) => forca)).toEqual(["A", "B", "C"]);
        proxima = assinada.proxima_volta_id;
      }
    }

    // ---- O rodeio ----
    // O Pix de cinco equipes cai na conta com o rodeio já no Hub: a secretaria decide cada um antes do sorteio.
    for (const { compra } of equipes.filter(({ origem }) => origem === "ONLINE_TARDIO")) if (compra) expect(await avisarPagamento(cloud, compra)).toBe("AGUARDANDO_HUB");
    await abrirCaixa();
    const tardias = equipes.filter(({ origem }) => origem === "ONLINE_TARDIO");
    await vi.waitFor(async () => {
      const { pendentes } = z.object({ pendentes: z.array(pendenciaOnlineSchema) }).parse((await insistir("secretaria", "GET", `rodeios/${RODEIO}/inscricoes/online-pendentes`)).dados);
      expect(pendentes.map(({ inscricao_id }) => inscricao_id).sort()).toEqual(tardias.map(({ inscricao_id }) => inscricao_id).sort());
    }, { timeout: 60_000, interval: 300 });
    for (const { inscricao_id, compra } of tardias) await mandar("secretaria", `rodeios/${RODEIO}/inscricoes/${inscricao_id}/decisao-online`, { device_id: "balcao", transacao_id: compra?.transacao_id, acao: "INCLUIR" }, 201);

    const doBalcao = (prova: Prova) => equipesDe(prova, "BALCAO", "PRE_FILA_ANTES", "PRE_FILA_DURANTE");
    const criancas = [...equipesDe("VACA", "BALCAO", "PRE_FILA_ANTES"), ...equipesDe("VACA", "PRE_FILA_DURANTE")], naPorteira = criancas.slice(-ENCAIXES);
    for (const equipe of [...doBalcao("DUPLA"), ...criancas.slice(0, -ENCAIXES)]) await inscreverNoBalcao(equipe);

    let vacaCorrendo: () => void = () => undefined, individuaisProntos: () => void = () => undefined;
    const vacaSorteada = new Promise<void>((resolve) => { vacaCorrendo = resolve; }), individuaisInscritos = new Promise<void>((resolve) => { individuaisProntos = resolve; });
    const quedaDeEnergia = sortearInteiro(500, 900, "energia");
    let energiaCaiu = false, terminou = false;
    await Promise.all([
      (async () => { await correrProva("DUPLA", "juizC1", "juizChefe"); await individuaisInscritos; await correrProva("INDIVIDUAL", "juizC1", "juizChefe"); })(),
      correrProva("VACA", "juizVP", "diretor", vacaCorrendo),
      (async () => {
        await fecharCaixa(); await abrirCaixa();
        await vacaSorteada;
        const individuais = doBalcao("INDIVIDUAL"), intervalo = Math.ceil(individuais.length / ENCAIXES);
        for (const [i, equipe] of individuais.entries()) {
          await inscreverNoBalcao(equipe);
          const encaixe = i % intervalo === 0 ? naPorteira.shift() : undefined;
          if (encaixe) { await inscreverNoBalcao(encaixe); feito.encaixes++; }
        }
        for (const encaixe of naPorteira.splice(0)) { await inscreverNoBalcao(encaixe); feito.encaixes++; }
        individuaisProntos();
      })(),
      // No meio de tudo o notebook do parque perde a energia, sem aviso, e volta.
      (async () => {
        while (feito.validas < quedaDeEnergia && !terminou) await pausa(20);
        await hub.derrubar("SIGKILL");
        energiaCaiu = true;
        await pausa(300);
        await hub.ligar();
      })(),
    ]).finally(() => { terminou = true; });
    await fecharCaixa();
    expect(energiaCaiu).toBe(true);

    // ---- A internet volta de vez e a fila esvazia ----
    const bancoHub = await openDatabase({ url: hub.urlHub });
    hub.aoEncerrar(async () => { bancoHub.client.close(); });
    await vi.waitFor(async () => {
      const [fila] = (await bancoHub.client.execute("SELECT count(*) AS total, sum(sync_status = 'SENT') AS enviados FROM local_event_store")).rows;
      const [cursor] = (await bancoHub.client.execute("SELECT seq FROM entradas_hub_cursores")).rows, [diario] = (await nuvem.client.execute("SELECT max(seq) AS seq FROM entradas_hub")).rows;
      expect({ enviados: fila?.enviados, cursor: cursor?.seq }).toEqual({ enviados: fila?.total, cursor: diario?.seq });
    }, { timeout: 120_000, interval: 250 });
    const { ocorridas, faltam, recusadas, falhas, lotes } = rede.relatorio();
    expect(falhas).toEqual([]);
    expect(faltam).toEqual([]);
    expect(ocorridas).toHaveLength(QUEDAS);

    // ---- Paridade ----
    const eventos = await lerTabela(bancoHub.client, "local_event_store"), recebimentos = await lerTabela(nuvem.client, "hub_sync_receipts");
    expect(eventos.map(({ seq }) => seq)).toEqual(eventos.map((_, i) => i + 1));
    const resumirEvento = (linha: Record<string, unknown>, seq: string) => `${linha[seq]} ${linha.client_mutation_id} ${linha.event_type}`;
    expect(recebimentos.map((linha) => resumirEvento(linha, "hub_seq")).sort()).toEqual(eventos.map((linha) => resumirEvento(linha, "seq")).sort());
    const { diferencas, linhas, canonicos } = await compararBancos(bancoHub.client, nuvem.client, {});
    const numeroDe = new Map(outraEntidade.map((numero) => [gerarCpf(numero), numero])), daNuvem = await nuvem.db.select().from(competidores).where(inArray(competidores.cpf, [...numeroDe.keys()]));
    const idNaNuvem = (numero: number) => z.string().parse(daNuvem.find(({ cpf }) => numeroDe.get(cpf) === numero)?.id);
    const divergentes = await nuvem.db.select().from(audit_logs).where(eq(audit_logs.acao, "CADASTRO_DIVERGENTE"));
    expect(divergentes.map(({ registro_id, valor_novo_json }) => ({ registro_id, valor_novo_json }))).toEqual([{ registro_id: idNaNuvem(JA_NA_NUVEM.divergente), valor_novo_json: JSON.stringify({ campos: ["nome", "data_nascimento"], menor_sem_consentimento: false }) }]);
    // Só pode ser diferente o que nasceu antes do Hub e fora dele. A ficha de quem a nuvem já conhecia fica com a data antiga e, na divergência, com os dados antigos e um aviso.
    const colunas = (numero: number, ...nomes: string[]) => nomes.map((coluna) => `competidores ${idNaNuvem(numero)} ${coluna}`);
    expect(diferencas.map((item) => `${item.tabela} ${item.id} ${item.situacao === "DIFERENTE" ? item.coluna : item.situacao}`).sort()).toEqual([
      ...colunas(JA_NA_NUVEM.igual, "created_at", "updated_at"), ...colunas(JA_NA_NUVEM.incompleto, "created_at"), ...colunas(JA_NA_NUVEM.divergente, "nome", "data_nascimento", "telefone_whatsapp", "created_at", "updated_at"),
      `competidores ${idNaNuvem(JA_NA_NUVEM.ausente)} SO_NA_NUVEM`, ...divergentes.map(({ id }) => `audit_logs ${id} SO_NA_NUVEM`), `rodeios ${RASCUNHO} SO_NA_NUVEM`,
    ].sort());
    expect([...canonicos.values()].sort()).toEqual([JA_NA_NUVEM.igual, JA_NA_NUVEM.incompleto, JA_NA_NUVEM.divergente].map(idNaNuvem).sort());

    // ---- A conta feita à parte ----
    const somar = (valores: readonly number[]) => valores.reduce((total, valor) => total + valor, 0);
    const inscricaoDe = ({ inscricao_id }: Equipe) => z.string().parse(inscricao_id), noBalcao = equipes.flatMap(({ balcao }) => balcao ? [balcao] : []), online = equipes.flatMap(({ compra }) => compra ? [compra] : []);
    const doCaos = [...provas.values()].map(({ modalidade_id }) => modalidade_id);
    const esperado = {
      inscricoes: equipes.map((equipe) => { const valor = equipe.balcao?.valor ?? equipe.compra?.da_entidade; return { id: inscricaoDe(equipe), modalidade_id: daProva(equipe.prova).modalidade_id, pagamento: "PAGO", forca: forcaDe(equipe), valor }; }),
      positivas: equipes.flatMap((equipe) => { const positivas = positivasDe(equipe); return positivas ? [{ id: inscricaoDe(equipe), positivas }] : []; }),
      julgamentos: { POSITIVA: somar(equipes.map(positivasDe)), NEGATIVA: ARMADAS - somar(equipes.map(positivasDe)), total: ARMADAS + feito.refugos + feito.desfeitas + feito.revisadas },
      forcas: NOMES_PROVA.map((prova) => Object.fromEntries(["A", "B", "C", null].map((forca) => [String(forca), equipesDe(prova).filter((equipe) => forcaDe(equipe) === forca).length]))),
      balcao: Object.fromEntries(METODOS.map((metodo) => [metodo, somar(noBalcao.filter((item) => item.metodo === metodo).map(({ valor }) => valor))])),
      online: { quantidade: online.length, bruto: somar(online.map(({ valor }) => valor)), da_entidade: somar(online.map(({ da_entidade }) => da_entidade)) },
      turnos: [...new Set(noBalcao.map(({ sessao_id }) => sessao_id))].map((sessao_id) => FUNDO + somar(noBalcao.filter((item) => item.sessao_id === sessao_id && item.metodo === "DINHEIRO").map(({ valor }) => valor))),
    };
    expect(esperado.inscricoes).toHaveLength(300);
    const porId = <T extends { id: string }>(itens: readonly T[]) => [...itens].sort((a, b) => a.id < b.id ? -1 : 1);
    for (const { db, client } of [bancoHub, nuvem]) {
      const equipesNoBanco = await db.select().from(inscricoes).where(inArray(inscricoes.modalidade_id, doCaos));
      const pagas = equipesNoBanco.filter(({ id }) => !nuncaPagas.includes(id));
      expect(equipesNoBanco.filter(({ id }) => nuncaPagas.includes(id)).map(({ status_pagamento, valor_pago_centavos }) => ({ status_pagamento, valor_pago_centavos }))).toEqual(nuncaPagas.map(() => ({ status_pagamento: "PENDENTE", valor_pago_centavos: 0 })));
      expect(porId(pagas.map(({ id, modalidade_id, status_pagamento, forca_atribuida, valor_pago_centavos }) => ({ id, modalidade_id, pagamento: status_pagamento, forca: forca_atribuida, valor: valor_pago_centavos })))).toEqual(porId(esperado.inscricoes));
      expect(doCaos.map((modalidade) => Object.fromEntries(["A", "B", "C", null].map((forca) => [String(forca), pagas.filter(({ modalidade_id, forca_atribuida }) => modalidade_id === modalidade && forca_atribuida === forca).length])))).toEqual(esperado.forcas);

      const historico = await db.select().from(julgamentos).where(inArray(julgamentos.inscricao_id, pagas.map(({ id }) => id)));
      const ativas = historico.filter(({ is_superseded, resultado_binario }) => is_superseded === 0 && resultado_binario !== "REPETICAO"), positivas = ativas.filter(({ resultado_binario }) => resultado_binario === "POSITIVA");
      expect({ POSITIVA: positivas.length, NEGATIVA: ativas.length - positivas.length, total: historico.length }).toEqual(esperado.julgamentos);
      const porEquipe = new Map<string, number>();
      for (const { inscricao_id } of positivas) porEquipe.set(inscricao_id, (porEquipe.get(inscricao_id) ?? 0) + 1);
      expect(porId([...porEquipe].map(([id, soma]) => ({ id, positivas: soma })))).toEqual(porId(esperado.positivas));
      // Cada armada válida existe uma vez só: nem perdida na queda, nem repetida no reenvio.
      expect(new Set(ativas.map(({ volta_id, inscricao_id, competidor_id, numero_tentativa }) => `${volta_id}|${inscricao_id}|${competidor_id}|${numero_tentativa}`)).size).toBe(ARMADAS);
      expect([C1, VP].map((cancha) => ativas.filter(({ cancha_id }) => cancha_id === cancha).length)).toEqual([600, 600]);

      const pagos = await db.select().from(transacoes_financeiras).where(and(eq(transacoes_financeiras.rodeio_id, RODEIO), eq(transacoes_financeiras.status, "PAGO"), inArray(transacoes_financeiras.inscricao_id, pagas.map(({ id }) => id))));
      expect(pagos).toHaveLength(300);
      const doOnline = pagos.filter(({ origem }) => origem === "ONLINE");
      expect({ quantidade: doOnline.length, bruto: somar(doOnline.map((item) => item.valor_bruto_centavos)), da_entidade: somar(doOnline.map((item) => item.valor_liquido_ctg_centavos)) }).toEqual(esperado.online);
      expect(Object.fromEntries(METODOS.map((metodo) => [metodo, somar(pagos.filter((item) => item.origem === "SECRETARIA" && item.metodo === metodo).map((item) => item.valor_bruto_centavos))]))).toEqual(esperado.balcao);
      expect((await db.select().from(sessoes_caixa).orderBy(sessoes_caixa.aberto_em)).map(({ saldo_declarado_fechamento_centavos }) => saldo_declarado_fechamento_centavos)).toEqual(esperado.turnos);
      expect(await conferirIntegridade(client)).toEqual({ integridade: ["ok"], chavesQuebradas: 0 });
    }

    // ---- O fechamento que a comissão lê, dos dois lados ----
    const noHub = await insistir("patrao", "GET", `relatorios/rodeios/${RODEIO}/fechamento-financeiro`), naNuvem = await cloud.inject({ method: "GET", url: `/api/v1/relatorios/rodeios/${RODEIO}/fechamento-financeiro`, headers: { authorization: `Bearer ${tokenNuvem}` } });
    expect([noHub.status, naNuvem.statusCode]).toEqual([200, 200]);
    const semOrigem = ({ gerado_em: _gerado, fonte: _fonte, dados_do_hub_ate: _ate, ...fechamento }: FechamentoFinanceiro) => fechamento;
    const fechamento = fechamentoFinanceiroSchema.parse(noHub.dados);
    expect(semOrigem(fechamentoFinanceiroSchema.parse(naNuvem.json()))).toEqual(semOrigem(fechamento));
    expect(fechamento.balcao).toEqual({ quantidade: noBalcao.length, metodos_centavos: esperado.balcao, total_centavos: somar(noBalcao.map(({ valor }) => valor)) });
    expect(fechamento.online.liquido_centavos).toBe(esperado.online.da_entidade);
    expect(fechamento.turnos.map(({ esperado_centavos, diferenca_centavos }) => ({ esperado_centavos, diferenca_centavos }))).toEqual(esperado.turnos.map((esperado_centavos) => ({ esperado_centavos, diferenca_centavos: 0 })));

    // ---- O computador do parque se perde com tudo dentro, e outro refaz o banco ----
    await hub.derrubar("SIGKILL");
    const novo = await hub.montarComputador("novo.db"), autorizacao = { authorization: `Bearer ${tokenNuvem}` };
    const { atual, impedimento } = computadorParqueSchema.parse((await cloud.inject({ method: "GET", url: `/api/v1/rodeios/${RODEIO}/hub`, headers: autorizacao })).json());
    expect({ atual, impedimento }).toMatchObject({ atual: { device_id: hub.device, ultima_seq: eventos.length }, impedimento: null });
    const troca = await cloud.inject({ method: "POST", url: `/api/v1/rodeios/${RODEIO}/trocar-hub`, headers: autorizacao, payload: { client_mutation_id: v7(), device_novo: novo.device, ultima_seq: eventos.length, motivo: "O notebook do parque caiu na água" } });
    expect(troca.statusCode, troca.body).toBe(200);
    await novo.ligar();
    // A energia cai no meio da reconstrução. Ou o banco inteiro fica pronto, ou continua vazio e dá para tentar de novo.
    const interrompida = novo.instalar("recuperar").catch(() => null);
    await gravandoAgora(novo.url);
    await novo.derrubar("SIGKILL");
    expect(await interrompida).toBeNull();
    expect(await novo.noBanco(async (db) => [await db.$count(rodeios), await db.$count(julgamentos), await db.$count(audit_logs)])).toEqual([0, 0, 0]);
    await novo.ligar();
    const comecou = Date.now(), refeito = await novo.instalar("recuperar"), segundos = Math.round((Date.now() - comecou) / 100) / 10;
    expect([refeito.status, refeito.dados]).toEqual([200, { rodeio_id: RODEIO, tenant_id: expect.any(String), eventos: eventos.length, ultima_seq: eventos.length }]);
    const bancoNovo = await openDatabase({ url: novo.url });
    hub.aoEncerrar(async () => { bancoNovo.client.close(); });
    // Linha por linha, é o banco que se perdeu. A única novidade é a própria troca, com a assinatura de quem mandou trocar.
    const [assinatura] = await bancoNovo.db.select({ id: audit_logs.id }).from(audit_logs).where(eq(audit_logs.acao, "TROCAR_HUB"));
    const contraAntigo = await compararComputadores(bancoNovo.client, bancoHub.client);
    expect(contraAntigo.diferencas).toEqual([`audit_logs ${assinatura?.id} só no novo`, `hub_substituicoes ${novo.device} só no novo`]);
    expect(contraAntigo.linhas).toMatchObject({ inscricoes: linhas.inscricoes, julgamentos: linhas.julgamentos, local_event_store: eventos.length });
    expect(await conferirIntegridade(bancoNovo.client)).toEqual({ integridade: ["ok"], chavesQuebradas: 0 });
    process.stdout.write(`${JSON.stringify({ semente: SEMENTE, ...feito, eventos: eventos.length, lotes, recusadas, quedas: ocorridas, linhas, forcas: esperado.forcas, reconstrucao: { segundos, linhas: contraAntigo.linhas } })}\n`);
  } finally { await hub.encerrar(); }
}, 600_000);
