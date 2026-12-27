import { describe, expect, it } from "vitest";
import { modalidadeRodeioSchema, patrocinadorRodeioSchema, pinNovoSchema, rodeioConfiguradoSchema } from "@gestao-campeira/contracts";
import type { MembroEquipe, ModalidadeCadastro } from "@gestao-campeira/contracts";
import { MODELOS_MODALIDADE } from "@gestao-campeira/engines";
import { v7 } from "uuid";
import { armadasDosIntegrantes, avisoDasForcas, comandoDoHub, errosDosCampos, esperaComputadorNovo, faixasSemForca, faltasDaEquipe, formularioDaProva, formularioDoMembro, formularioDoPatrocinador, formularioDoRodeio, lerMembro, lerPatrocinador, lerProva, lerRodeio, linksDoDia, membroExigeMotivo, mudarModo, mudarPremio, ondeAparece, passosDoPreparo, precosZerados, provaEmBranco, proximaColocacao, provaExigeMotivo, resumoDaCategoria, resumoDaProva, resumoDosLotes, rodeioExigeMotivo, rodeioNovo, slugDoNome, sortearPin, totalDigitado, ultimoDiaDoCartao, diaPorExtenso } from "../src/lib/cadastro";
import { caberNoLimite } from "../src/lib/imagem";
import type { Desenhar } from "../src/lib/imagem";

const modelo = (codigo: string): ModalidadeCadastro => {
  const achado = MODELOS_MODALIDADE.find((item) => item.codigo === codigo);
  if (!achado) throw new Error(`Modelo ausente: ${codigo}`);
  return achado.modalidade;
};
const completo = { ...rodeioNovo(), nome: "39º Rodeio de Santo Ângelo", slug: "39-rodeio", local_parque: "Parque Siegfried Ritter", cidade: "Santo Ângelo", data_inicio: "2027-03-12", data_fim: "2027-03-14" };
const gravado = (mudancas: object = {}) => rodeioConfiguradoSchema.parse({ id: v7(), nome: "39º Rodeio de Santo Ângelo", slug: "39-rodeio", local_parque: "Parque Siegfried Ritter", cidade: "Santo Ângelo", uf: "RS", data_inicio: "2027-03-12", data_fim: "2027-03-14", regulamento_base: "MTG_RS_2026", modelo_cobranca: "SPLIT_COM_PISO", piso_minimo_centavos: 0,
  aceitar_cartao_online: 1, cartao_cutoff_dias_antes: 5, pix_dividido: 0, pix_parcelas_max: 1, cartao_parcelas_max: 1, status: "INSCRICOES_ABERTAS", midia: { intervaloRotacaoSegundos: 10, broadcastDelayMs: 2500, mostrarPatrocinadoresOverlay: true }, updated_at: "2026-12-22T10:00:00.000Z", ...mudancas });

describe("dados do rodeio", () => {
  it("transforma o nome em endereço público sem acento nem símbolo", () => {
    expect(slugDoNome("38º Rodeio de Santo Ângelo")).toBe("38-rodeio-de-santo-angelo");
    expect(slugDoNome("  Taça das Missões — 2027! ")).toBe("taca-das-missoes-2027");
    expect(slugDoNome("ção")).toBe("cao");
    const longo = slugDoNome("rodeio ".repeat(30)); expect(longo.length).toBeLessThanOrEqual(80); expect(longo.endsWith("-")).toBe(false);
  });
  it("lê o formulário e devolve o mesmo cadastro que está gravado", () => {
    const { id: _id, regulamento_base: _r, modelo_cobranca: _m, piso_minimo_centavos: _p, status: _s, updated_at: _u, ...esperado } = gravado();
    expect(lerRodeio(formularioDoRodeio(gravado()))).toEqual({ dados: esperado, erros: {} });
  });
  it("diz em português o que falta em cada campo", () => {
    const { dados, erros } = lerRodeio({ ...rodeioNovo(), slug: "Rodeio Bonito", data_inicio: "12/03", corte: "3", rotacao: "", conferencia: "0,5" });
    expect(dados).toBeNull();
    expect(erros).toMatchObject({ nome: "Preencha este campo.", slug: "Use só letras minúsculas sem acento, números e hífens.", data_inicio: "Digite a data completa, como 15/03/2027.", data_fim: "Digite a data completa, como 15/03/2027.",
      cartao_cutoff_dias_antes: "O cartão fecha no mínimo 5 dias antes do início.", "midia.intervaloRotacaoSegundos": "Digite um número inteiro.", "midia.broadcastDelayMs": "Use de 1 a 30 segundos." });
    expect(lerRodeio({ ...completo, data_fim: "2027-03-11" }).erros).toEqual({ data_fim: "O fim não pode ser antes do início." });
  });
  it("só pede motivo depois de abrir as inscrições, e só para o que já foi combinado", () => {
    const novo = lerRodeio({ ...formularioDoRodeio(gravado()), data_fim: "2027-03-15" }).dados, titulo = lerRodeio({ ...formularioDoRodeio(gravado()), nome: "Outro nome", rotacao: "15" }).dados;
    if (!novo || !titulo) throw new Error("Formulário recusado.");
    expect([rodeioExigeMotivo(gravado(), novo), rodeioExigeMotivo(gravado({ status: "RASCUNHO" }), novo), rodeioExigeMotivo(gravado(), titulo)]).toEqual([true, false, false]);
  });
  it("mostra o dia da semana e o último dia do cartão", () => {
    expect(diaPorExtenso("2027-03-12")).toBe("sexta-feira, 12/03/2027");
    // Faltando 5 dias já não vende: com início em 12/03, dia 07 está fechado e o último dia é 06.
    expect(ultimoDiaDoCartao("2027-03-12", "5")).toBe("sábado, 06/03/2027");
    expect([ultimoDiaDoCartao("12/03", "5"), ultimoDiaDoCartao("2027-03-12", "")]).toEqual(["", ""]);
  });
  it("usa a primeira mensagem de cada campo recusado pelo serviço", () => {
    expect(errosDosCampos([{ caminho: "rodeio.slug", mensagem: "Ocupado." }, { caminho: "rodeio.slug", mensagem: "Outra." }, { caminho: "motivo", mensagem: "Explique." }], "rodeio")).toEqual({ slug: "Ocupado.", motivo: "Explique." });
  });
});

describe("provas", () => {
  it.each(MODELOS_MODALIDADE.map(({ codigo }) => [codigo]))("abre e grava o modelo %s sem mudar nada", (codigo) => {
    expect(lerProva(formularioDaProva(modelo(codigo)))).toEqual({ dados: modelo(codigo), erros: {} });
  });
  it("preserva regra por volta, critério, recompra, categoria e premiação em percentual", () => {
    const base = modelo("DUELO_INDIVIDUAL"), categoria = { id: v7(), nome: "Força Livre", idade_min: 18, idade_max: null, genero: null, exige_responsavel_menor: 0 as const, distancia_raia_metros: 1.5, valor_override_centavos: 123456 };
    const prova: ModalidadeCadastro = { ...base, tamanho_equipe: 2, permite_recompra: 1, max_recompras: 2, valor_recompra_centavos: 15000, categorias: [categoria], regras: { ...base.regras, armadas_por_volta: 3, armadas_por_integrante: [2, 1], voltas_classificatorias: 3,
      eliminacao_direta: { min_armadas_por_volta_para_seguir: 1, volta_corte_recompra: 2, criterio_positivas: "POR_LACADOR", regras_por_volta: [{ numero_volta: 3, min_armadas_para_seguir: 2, criterio_positivas: "TOTAL_EQUIPE" }] },
      premiacao: { tipo: "PERCENTUAL_ARRECADADO", percentual_pote: 62.5, distribuicao_percentual: { "1": 60, "2": 40 } } } };
    expect(lerProva(formularioDaProva(prova))).toEqual({ dados: prova, erros: {} });
  });
  it("prova em branco só fica pronta quando a comissão preenche as regras", () => {
    const { dados, erros } = lerProva({ ...provaEmBranco(), ordem: "1", cancha: "" });
    expect(dados).toBeNull(); expect(erros).toMatchObject({ nome: "Informe o nome.", tamanho_equipe: "Escolha uma das opções.", "regras.premiacao.valores_fixos_centavos.1": "Digite o valor em reais, como 150 ou 150,00." });
  });
  it("campo em branco nunca vira zero", () => {
    const { dados, erros } = lerProva({ ...formularioDaProva(modelo("LACO_DUPLA")), online: "", balcao: "12.5", descanso: "", ordem: "x" });
    expect(dados).toBeNull();
    expect(erros).toEqual({ valor_online_centavos: "Digite o valor em reais, como 150 ou 150,00.", valor_balcao_centavos: "Digite o valor em reais, como 150 ou 150,00.", intervalo_minimo_descanso: "Digite um número inteiro.", ordem_exibicao: "Digite um número inteiro." });
  });
  it("aponta a força que a equipe não alcança e a quantidade que fica sem força", () => {
    const dupla = formularioDaProva(modelo("LACO_DUPLA"));
    expect([totalDigitado(dupla), avisoDasForcas(dupla)]).toEqual([8, "Quem fizer de 0 a 3 positivas fica fora das finais."]);
    const curta = { ...dupla, voltas: "3" };
    expect(lerProva(curta).erros["regras.forcas.0.max_armadas"]).toBe("A equipe lança 6 armadas na classificatória; ajuste a faixa da força A.");
    expect(faixasSemForca([{ min_armadas: 2, max_armadas: 3 }, { min_armadas: 6, max_armadas: 8 }], 9)).toEqual(["de 0 a 1", "de 4 a 5", "9"]);
    expect(avisoDasForcas(formularioDaProva(modelo("VACA_PIAZITO")))).toBe("Toda quantidade de positivas leva a alguma força.");
    expect(avisoDasForcas({ ...dupla, voltas: "" })).toBe("");
  });
  it("troca de formato sem deixar regra do formato antigo", () => {
    const dupla = formularioDaProva(modelo("LACO_DUPLA")), direta = mudarModo(dupla, "ELIMINACAO_DIRETA"), volta = mudarModo({ ...direta, recompra: true, valor_recompra: "50" }, "ACUMULATIVO_FORCAS");
    expect(lerProva(direta).dados?.regras).toMatchObject({ modo_avaliacao: "ELIMINACAO_DIRETA", forcas: [], eliminacao_direta: { min_armadas_por_volta_para_seguir: 1, volta_corte_recompra: 0 } });
    expect(lerProva({ ...volta, forcas: [{ nome: "Única", min: "0", max: "8" }] }).dados).toMatchObject({ permite_recompra: 0, max_recompras: 0, valor_recompra_centavos: null });
    expect(mudarPremio(dupla, "PERCENTUAL_ARRECADADO").premios).toEqual([{ colocacao: "1", valor: "" }, { colocacao: "2", valor: "" }]);
    expect([proximaColocacao([{ colocacao: "1", valor: "" }, { colocacao: "3", valor: "" }]), proximaColocacao([])]).toEqual(["2", "1"]);
    expect(armadasDosIntegrantes({ tamanho: "3", armadas_integrante: ["2"] })).toEqual(["2", "1", "1"]);
  });
  it("resume o que está gravado e avisa quando a inscrição sairia de graça", () => {
    const dupla = modelo("LACO_DUPLA"), piazito = modelo("VACA_PIAZITO");
    expect(resumoDaProva(dupla)).toEqual(["Dupla, 4 voltas classificatórias de 2 armadas por equipe", "Força A: de 7 a 8 · Força B: de 5 a 6 · Força C: 4"]);
    expect(resumoDaProva(modelo("DUELO_INDIVIDUAL"))).toEqual(["Individual, 1 volta classificatória de 1 armada", "Eliminação direta: segue quem acerta 1 ou mais por volta"]);
    expect(piazito.categorias.map(resumoDaCategoria)).toEqual(["até 10 anos, só homens, responsável legal obrigatório, raia de 2 m"]);
    expect([precosZerados(dupla), precosZerados({ ...dupla, valor_online_centavos: 1, valor_balcao_centavos: 1 })]).toEqual(["pela internet e na secretaria", ""]);
  });
  it("pede motivo só quando muda regra ou preço de quem já se inscreveu", () => {
    const dupla = modelo("LACO_DUPLA"), atual = (inscricoes: number) => modalidadeRodeioSchema.parse({ ...dupla, id: v7(), porteira_fechada_em: null, updated_at: "2026-12-22T10:00:00.000Z", inscricoes, prefilas_ativas: 0 });
    expect(provaExigeMotivo(atual(3), { ...dupla, valor_balcao_centavos: 100 })).toBe(true);
    expect(provaExigeMotivo(atual(3), { ...dupla, nome: "Outro nome", ordem_exibicao: 9 })).toBe(false);
    expect(provaExigeMotivo(atual(0), { ...dupla, valor_balcao_centavos: 100 })).toBe(false);
  });
});

describe("patrocinadores", () => {
  const gravada = patrocinadorRodeioSchema.parse({ id: v7(), nome_empresa: "Selaria Missioneira", logo: null, banner: null, cota: "OURO", peso_rotacao: 3, exibir_telao: 1, exibir_overlay: 0, exibir_mobile: 1, valor_cota_centavos: 150_050, ativo: 1, versao: "0".repeat(16) });
  it("lê o formulário e devolve o que está gravado, sem mandar a imagem que não mudou", () => {
    const { id: _id, versao: _v, logo: _l, banner: _b, ...patrocinador } = gravada;
    expect(lerPatrocinador(formularioDoPatrocinador(gravada))).toEqual({ dados: { patrocinador }, erros: {} });
    expect(ondeAparece(gravada)).toBe("telão e página do rodeio");
  });
  it("distingue retirar a imagem de não mexer nela", () => {
    expect(lerPatrocinador({ ...formularioDoPatrocinador(gravada), logo: null }).dados).toMatchObject({ logo: null });
    expect(lerPatrocinador(formularioDoPatrocinador(gravada)).dados).not.toHaveProperty("logo");
  });
  it("não aceita cadastro em branco nem peso fora do rodízio", () => {
    const { dados, erros } = lerPatrocinador({ ...formularioDoPatrocinador(null), peso: "11" });
    expect(dados).toBeNull(); expect(Object.keys(erros).sort()).toEqual(["patrocinador.nome_empresa", "patrocinador.peso_rotacao", "patrocinador.valor_cota_centavos"]);
  });
});

describe("equipe e preparação", () => {
  const pessoa = (papel: MembroEquipe["papel"], mudancas: Partial<MembroEquipe> = {}): MembroEquipe => ({ id: v7(), nome: "Fulano", email: null, papel, ativo: 1, tem_pin: true, tem_senha: false, versao: "0".repeat(16), ...mudancas });
  it("diz quem falta para a prova não parar", () => {
    expect(faltasDaEquipe([], 0)).toHaveLength(4);
    const equipe = [pessoa("DIRETOR_CAMPEIRO"), pessoa("SECRETARIA"), pessoa("JUIZ"), pessoa("NARRADOR", { tem_pin: false }), pessoa("NARRADOR", { ativo: 0 })];
    expect(faltasDaEquipe(equipe, 2)).toEqual(["Há 1 jurado com PIN para 2 canchas. Com provas ao mesmo tempo, cada cancha precisa do seu.", "Falta um narrador com PIN para chamar as equipes."]);
    expect(faltasDaEquipe([...equipe, pessoa("NARRADOR")], 1)).toEqual([]);
  });
  it("exige a função e só pede motivo quando muda o que a pessoa pode fazer", () => {
    expect(lerMembro({ ...formularioDoMembro(null), nome: "Ana Prado" }).erros).toEqual({ papel: "Escolha uma das opções." });
    const ana: MembroEquipe = { id: v7(), nome: "Ana Prado", email: null, papel: "NARRADOR", ativo: 1, tem_pin: true, tem_senha: false, versao: "0".repeat(16) };
    expect(lerMembro({ ...formularioDoMembro(ana), email: "  " }).dados).toEqual({ nome: "Ana Prado", email: null, papel: "NARRADOR", ativo: 1 });
    expect(membroExigeMotivo(ana, { papel: "NARRADOR", ativo: 1 })).toBe(false); expect(membroExigeMotivo(ana, { papel: "JUIZ", ativo: 1 })).toBe(true); expect(membroExigeMotivo(ana, { papel: "NARRADOR", ativo: 0 })).toBe(true);
  });
  it("sorteia um PIN que o cadastro aceita", () => {
    const sequencia = [4_294_500_000, 111111, 123456, 42]; let vez = 0;
    expect(sortearPin(() => sequencia[vez++] ?? 0)).toBe("000042");
    for (let i = 0; i < 200; i += 1) expect(pinNovoSchema.safeParse(sortearPin()).success).toBe(true);
  });
  it("monta o roteiro com o que já existe", () => {
    const vazio = passosDoPreparo({ canchas: [], provas: [], equipe: [], patrocinadores: [] });
    expect(vazio.map(({ area, situacao }) => [area, situacao])).toEqual([["canchas", "FALTA"], ["provas", "FALTA"], ["equipe", "FALTA"], ["patrocinadores", "OPCIONAL"]]);
    const [canchas, provas] = passosDoPreparo({ canchas: [{ ativa: 1 }, { ativa: 0 }], provas: [{ nome: "Vaca Parada", valor_online_centavos: 0, valor_balcao_centavos: 0 }], equipe: [], patrocinadores: [] });
    expect([canchas?.texto, provas?.texto]).toEqual(["1 cancha ativa.", "1 prova cadastrada. Sem cobrança: Vaca Parada."]);
  });
  it("lista os terminais só das canchas ativas", () => {
    const grupos = linksDoDia("https://rodeio.exemplo", "r1", [{ id: "c1", nome: "Principal", ativa: 1 }, { id: "c2", nome: "Antiga", ativa: 0 }]);
    expect(grupos.map(({ grupo }) => grupo)).toEqual(["Todo o rodeio", "Principal"]);
    expect(grupos[1]?.links.map(({ url }) => url)).toEqual(["https://rodeio.exemplo/jurado/c1/operacao?rodeio=r1", "https://rodeio.exemplo/narrador/c1?rodeio=r1", "https://rodeio.exemplo/telao/r1/c1", "https://rodeio.exemplo/overlay/r1/c1?chroma=green", "https://rodeio.exemplo/overlay/r1/c1?chroma=green&ensaio=1"]);
  });
});

describe("computador do parque", () => {
  const antigo = v7(), novo = v7(), em = "2026-12-23T10:00:00.000Z";
  const atual = (device_id: string, ultima_seq: number) => ({ device_id, nome: null, assumiu_em: em, ultima_seq, ultimo_registro_em: em });
  const troca = (device_novo: string, ultima_seq: number) => ({ device_anterior: antigo, device_novo, ultima_seq, criado_em: em, motivo: "Notebook caiu na água", por: "Patrão" });
  it("ensina a preparar o novo só enquanto ele não manda o primeiro registro", () => {
    expect(esperaComputadorNovo({ atual: null, trocas: [] })).toBe(false);
    expect(esperaComputadorNovo({ atual: atual(antigo, 40), trocas: [] })).toBe(false);
    expect(esperaComputadorNovo({ atual: atual(novo, 40), trocas: [troca(novo, 40)] })).toBe(true);
    expect(esperaComputadorNovo({ atual: atual(novo, 41), trocas: [troca(novo, 40)] })).toBe(false);
  });
  it("vale a última troca quando houve mais de uma", () => {
    const terceiro = v7();
    expect(esperaComputadorNovo({ atual: atual(terceiro, 55), trocas: [troca(novo, 40), troca(terceiro, 55)] })).toBe(true);
    expect(comandoDoHub("recuperar", "r1")).toBe("pnpm --filter @gestao-campeira/hub-lan recuperar r1"); expect(comandoDoHub("carregar", "r1")).toBe("pnpm --filter @gestao-campeira/hub-lan carregar r1");
  });
});

describe("imagem do patrocinador", () => {
  const original = { largura: 4000, altura: 2000 }, caixa = { largura: 400, altura: 400 };
  /** Peso proporcional à área e à qualidade, como num arquivo de verdade. */
  const navegador = (gravaWebp: boolean, usados: string[] = []): Desenhar => (largura, altura, formato, qualidade) => {
    const real = formato === "image/webp" && !gravaWebp ? "image/png" : formato; usados.push(`${largura}x${altura} ${real} ${qualidade}`);
    return `data:${real};base64,`.padEnd(Math.round(largura * altura * (real === "image/png" ? 1 : qualidade / 2)), "A");
  };
  it("reduz para a caixa mantendo a proporção e não aumenta imagem pequena", () => {
    const usados: string[] = []; caberNoLimite(original, caixa, 1_000_000, navegador(true, usados)); caberNoLimite({ largura: 50, altura: 20 }, caixa, 1_000_000, navegador(true, usados));
    expect(usados).toEqual(["400x200 image/webp 0.9", "50x20 image/webp 0.9"]);
  });
  it("baixa a qualidade antes do tamanho e desiste quando não cabe", () => {
    const usados: string[] = []; expect(caberNoLimite(original, caixa, 30_000, navegador(true, usados))?.length).toBeLessThanOrEqual(30_000);
    expect(usados).toEqual(["400x200 image/webp 0.9", "400x200 image/webp 0.8", "400x200 image/webp 0.7"]);
    expect(caberNoLimite(original, caixa, 10, navegador(true))).toBeNull();
  });
  it("sem WebP, usa JPEG no que é opaco e PNG menor no que é transparente", () => {
    expect(caberNoLimite(original, caixa, 35_000, navegador(false), false)?.startsWith("data:image/jpeg")).toBe(true);
    expect(caberNoLimite(original, caixa, 35_000, navegador(false), true)?.startsWith("data:image/png")).toBe(true);
  });
});

it("lê os lotes e as facilidades de pagamento do jeito que a pessoa digita e aponta o campo errado", () => {
  const prova = { ...formularioDaProva(modelo("LACO_DUPLA")), nome: "Laço Dupla", online: "240,00", balcao: "260,00", lotes: [{ ate: "2027-01-10", valor: "200" }, { ate: "2027-02-10", valor: "220,50" }] };
  const lida = lerProva(prova);
  expect(lida.dados?.lotes).toEqual([{ ate: "2027-01-10", valor_centavos: 20_000 }, { ate: "2027-02-10", valor_centavos: 22_050 }]);
  expect(formularioDaProva(lida.dados ?? modelo("LACO_DUPLA")).lotes).toEqual([{ ate: "2027-01-10", valor: "200,00" }, { ate: "2027-02-10", valor: "220,50" }]);
  expect(resumoDosLotes(lida.dados ?? modelo("LACO_DUPLA"))).toContain("10/01/2027");
  expect(Object.keys(lerProva({ ...prova, lotes: [{ ate: "", valor: "" }] }).erros)).toEqual(["lotes.0.ate", "lotes.0.valor_centavos"]);
  expect(lerRodeio({ ...completo, pix_dividido: true, pix_parcelas: "3", cartao_parcelas: "6" }).dados).toMatchObject({ pix_dividido: 1, pix_parcelas_max: 3, cartao_parcelas_max: 6 });
  expect(rodeioNovo()).toMatchObject({ pix_dividido: false, pix_parcelas: "1", cartao_parcelas: "1" });
});
