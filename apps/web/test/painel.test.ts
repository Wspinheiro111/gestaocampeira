import { describe, expect, it } from "vitest";
import type { PreviaHomologacao, PreviaPremiacao, ProvaPainel, VoltaPainel } from "@gestao-campeira/contracts";
import { aceitaRacha, efeitoDaHomologacao, lerPremiacao, nomeCampo, passoDaProva, passoDaVolta, podeFazer, quemFaz, situacaoSugerida, tituloVolta, valorCampo } from "../src/lib/painel";

const id = (final: number) => `018f7f11-0000-7000-8000-${String(final).padStart(12, "0")}`;
const C1 = id(1), VP = id(2);
const volta = (dados: Partial<VoltaPainel>): VoltaPainel => ({ id: id(10), cancha_id: C1, numero_volta: 1, fase: "CLASSIFICATORIA", forca: null, status: "EM_ANDAMENTO", equipes: 12, concluidas: 4, puladas: 0, conflitos: 0, desfecho: null, campea: null, premio_assinado: false, homologada_por: null, homologada_em: null, ...dados });
const prova = (dados: Partial<ProvaPainel>): ProvaPainel => ({ modalidade_id: id(20), nome: "Laço Dupla", cancha_padrao_id: C1, permite_racha: true, porteira_aberta: true, inscricoes: 12, pagamentos_a_decidir: 0, voltas: [], ...dados });
const canchas = (ativa: string | null = null) => [{ id: C1, nome: "Cancha 1", codigo: "C1", ativa: true, volta_ativa_id: ativa }, { id: VP, nome: "Vaca Parada", codigo: "VP", ativa: false, volta_ativa_id: null }];

describe("o que falta em cada prova", () => {
  it("resolve pagamentos antes do primeiro sorteio e espera a cancha ficar livre", () => {
    const livre = { canchas: canchas(), provas: [] }, ocupada = { canchas: canchas(id(10)), provas: [] };
    expect(passoDaProva(prova({ inscricoes: 0 }), livre).tipo).toBe("NADA");
    expect(passoDaProva(prova({ pagamentos_a_decidir: 1 }), livre)).toEqual({ tipo: "SECRETARIA", texto: "1 pagamento online espera decisão na secretaria antes do sorteio." });
    expect(passoDaProva(prova({}), livre)).toEqual({ tipo: "SORTEAR", texto: "12 equipes. Falta sortear a ordem de chamada." });
    // A Vaca Parada está desativada: sem cancha livre não há sorteio.
    expect(passoDaProva(prova({}), ocupada).tipo).toBe("NADA");
  });

  it("mostra a decisão que trava a volta antes de oferecer a homologação", () => {
    const painel = { canchas: canchas(id(10)), provas: [] }, dona = prova({});
    expect(passoDaVolta(volta({}), dona, painel)).toEqual({ tipo: "ACOMPANHAR", texto: "4 de 12 equipes concluíram." });
    expect(passoDaVolta(volta({ concluidas: 11, puladas: 1, conflitos: 2 }), dona, painel)).toEqual({ tipo: "CONFERIR", texto: "11 de 12 equipes concluíram. A comissão precisa decidir: 2 armadas com resultado divergente e 1 equipe pulada." });
    expect(passoDaVolta(volta({ concluidas: 12 }), dona, painel).texto).toBe("Todas as armadas foram lançadas. Falta conferir e homologar.");
    expect(passoDaVolta(volta({ concluidas: 12, conflitos: 1 }), dona, painel).texto).toContain("1 armada com resultado divergente");
  });

  it("diz por que uma final programada ainda não pode ser sorteada", () => {
    const finalA = volta({ id: id(11), status: "PENDENTE", fase: "FORCA_FINAL", forca: "A", numero_volta: 3, equipes: 5, concluidas: 0 }), finalB = { ...finalA, id: id(12), forca: "Força B", equipes: 1 };
    const correndo = volta({ id: id(13), fase: "FORCA_FINAL", forca: "C", numero_volta: 3 });
    const dona = prova({ voltas: [finalA, finalB] });
    expect(passoDaVolta(finalA, dona, { canchas: canchas(), provas: [dona] })).toEqual({ tipo: "SORTEAR", texto: "5 equipes na disputa. Falta sortear a ordem de chamada." });
    expect(passoDaVolta(finalB, dona, { canchas: canchas(), provas: [dona] }).tipo).toBe("CONFERIR");
    expect(passoDaVolta(finalA, prova({ voltas: [finalA, correndo] }), { canchas: canchas(), provas: [] }).texto).toContain("Espera terminar: Final da Força C");
    const outra = prova({ modalidade_id: id(21), nome: "Vaca Parada", voltas: [volta({ id: id(14) })] });
    expect(passoDaVolta(finalA, dona, { canchas: canchas(id(14)), provas: [dona, outra] }).texto).toBe("5 equipes. A cancha Cancha 1 está com Vaca Parada, 1ª volta classificatória.");
    expect(passoDaVolta({ ...finalA, cancha_id: VP }, dona, { canchas: canchas(), provas: [dona] }).texto).toBe("A cancha desta volta está desativada.");
  });

  it("cobra a premiação da campeã e não a do acordo", () => {
    const painel = { canchas: canchas(), provas: [] }, fim = { status: "HOMOLOGADA", fase: "MATA_MATA", forca: "A", numero_volta: 4 } as const;
    expect(passoDaVolta(volta({ ...fim, desfecho: "CAMPEA" }), prova({}), painel).tipo).toBe("PREMIAR");
    expect(passoDaVolta(volta({ ...fim, desfecho: "CAMPEA", premio_assinado: true }), prova({}), painel).tipo).toBe("NADA");
    expect(passoDaVolta(volta({ ...fim, desfecho: "RACHA" }), prova({}), painel)).toEqual({ tipo: "NADA", texto: "Encerrada por acordo de racha." });
  });

  it("nomeia as voltas e só oferece racha entre finalistas de prova que permite", () => {
    expect(tituloVolta({ fase: "CLASSIFICATORIA", forca: null, numero_volta: 2 })).toBe("2ª volta classificatória");
    expect(tituloVolta({ fase: "FORCA_FINAL", forca: "Força A", numero_volta: 3 })).toBe("Final da Força A");
    expect(tituloVolta({ fase: "MATA_MATA", forca: null, numero_volta: 4 })).toBe("Mata-mata, volta 4");
    const final = volta({ fase: "MATA_MATA", status: "PENDENTE", equipes: 3 });
    expect([aceitaRacha(final, prova({})), aceitaRacha(final, prova({ permite_racha: false })), aceitaRacha({ ...final, equipes: 1 }, prova({})), aceitaRacha(volta({}), prova({}))]).toEqual([true, false, false, false]);
  });

  it("diz quem chamar quando a pessoa não pode decidir", () => {
    expect(podeFazer("JUIZ_CHEFE", "SORTEAR")).toBe(false);
    expect(podeFazer("DIRETOR_CAMPEIRO", "SORTEAR")).toBe(true);
    expect(podeFazer("PATRAO", "CONFERIR")).toBe(false);
    expect(quemFaz("CONFERIR")).toBe("diretor campeiro ou juiz chefe");
    expect((["PATRAO", "DIRETOR_CAMPEIRO", "JUIZ_CHEFE", "JUIZ", "TESOUREIRO", "NARRADOR", "SECRETARIA"] as const).filter((papel) => podeFazer(papel, "ACESSOS"))).toEqual(["PATRAO", "DIRETOR_CAMPEIRO", "JUIZ_CHEFE"]);
  });
});

const linha = (numero: number, dados: Partial<PreviaHomologacao["resultados"][number]> = {}): PreviaHomologacao["resultados"][number] => ({ inscricao_id: id(100 + numero), codigo_formacao: `LD-${numero}`, posicao: numero, status: "CONCLUIDO", positivas: 2, concluida: true, classificacao_sugerida: "PONTUA", forca_sugerida: null, situacao_forca_sugerida: null, conflitos_pendentes: 0, historico_pendente: false, ...dados });
const previa = (dados: Partial<PreviaHomologacao>): PreviaHomologacao => ({ volta_id: id(10), status: "EM_ANDAMENTO", modo_avaliacao: "ACUMULATIVO_FORCAS", resultados: [linha(1), linha(2)], pronta_para_conferencia: true, apuracao_final_sugerida: null, resultado_homologado: null, versao: "a".repeat(64), desfecho_sugerido: null, equipes: [], ...dados });

describe("o que a homologação provoca", () => {
  it("não promete nada antes de a volta estar pronta nem depois de homologada", () => {
    expect(efeitoDaHomologacao(previa({ pronta_para_conferencia: false }), null)).toBeNull();
    expect(efeitoDaHomologacao(previa({ status: "HOMOLOGADA" }), null)).toBeNull();
  });
  it("lista as finais por força e destaca quem ficou sem força", () => {
    const forca = (nome: string | null) => ({ forca_sugerida: nome, situacao_forca_sugerida: nome ? "CLASSIFICADA_EM_FORCA" as const : "SEM_FORCA" as const });
    const efeito = efeitoDaHomologacao(previa({ resultados: [linha(1, forca("B")), linha(2, forca("A")), linha(3, forca("A")), linha(4, forca(null))] }), null);
    expect(efeito?.frases).toEqual(["Final da Força A com 2 equipes.", "Final da Força B com 1 equipe."]);
    expect(efeito?.semForca).toEqual([id(104)]);
    expect([situacaoSugerida(linha(1, forca("A"))), situacaoSugerida(linha(1, forca(null))), situacaoSugerida(linha(1))]).toEqual(["Força A", "Sem força", "Soma pontos"]);
    expect(efeitoDaHomologacao(previa({}), null)?.frases).toEqual(["Fica pronta a próxima volta classificatória com 2 equipes."]);
  });
  it("explica o mata-mata e a campeã", () => {
    const apurar = (status: "CAMPEAO_DEFINIDO" | "MATA_MATA_CONTINUA" | "REPETIR_RODADA_TODOS_ERRARAM", finalistas: string[]) => efeitoDaHomologacao(previa({ apuracao_final_sugerida: { status, finalistas } }), null);
    expect(apurar("CAMPEAO_DEFINIDO", [id(101)])).toMatchObject({ campea: id(101), decisoes: [] });
    expect(apurar("MATA_MATA_CONTINUA", [id(101), id(102)])?.frases).toEqual(["2 equipes acertaram e seguem em nova rodada de mata-mata."]);
    expect(apurar("REPETIR_RODADA_TODOS_ERRARAM", [id(101), id(102)])?.frases[0]).toContain("Todas erraram");
  });
  it("não decide pela comissão quando o regulamento não responde", () => {
    const unica = previa({ status: "PENDENTE", resultados: [], pronta_para_conferencia: false, desfecho_sugerido: { situacao: "EQUIPE_UNICA", inscricoes: [id(101)], decisoes: ["DECLARAR_CAMPEA", "SEGUIR_DISPUTA"] } });
    expect(efeitoDaHomologacao(unica, null)).toMatchObject({ campea: null, frases: [], situacao: "EQUIPE_UNICA", decisoes: ["DECLARAR_CAMPEA", "SEGUIR_DISPUTA"] });
    expect(efeitoDaHomologacao(unica, "DECLARAR_CAMPEA")?.campea).toBe(id(101));
    expect(efeitoDaHomologacao(unica, "SEGUIR_DISPUTA")?.campea).toBeNull();
    const segue = previa({ modo_avaliacao: "ELIMINACAO_DIRETA", resultados: [linha(1), linha(2), linha(3)], desfecho_sugerido: { situacao: "SEGUE", inscricoes: [id(101), id(102)], decisoes: [] } });
    expect(efeitoDaHomologacao(segue, null)?.frases).toEqual(["2 equipes seguem na disputa.", "1 equipe sai da disputa."]);
  });
});

describe("premiação digitada", () => {
  const equipe = (numero: number, premiacao: PreviaPremiacao["equipes"][number]["premiacao"] = null) => ({ inscricao_id: id(100 + numero), codigo_formacao: `LD-${numero}`, integrantes: ["Fulano"], premiacao });
  const disputa = { campeao_inscricao_id: id(101), equipes: [equipe(1), equipe(2), equipe(3)] };
  it("aceita campeã e demais colocações, inclusive só troféu", () => {
    expect(lerPremiacao(disputa, { [id(101)]: { colocacao: "1", valor: "1.500,00" }, [id(102)]: { colocacao: "2", valor: "0" }, [id(103)]: { colocacao: "", valor: " " } })).toEqual({ erros: [], colocacoes: [{ inscricao_id: id(101), colocacao: 1, valor_centavos: 150_000 }, { inscricao_id: id(102), colocacao: 2, valor_centavos: 0 }] });
  });
  it("aponta a equipe com problema", () => {
    expect(lerPremiacao(disputa, {}).erros).toEqual(["Inclua a equipe campeã."]);
    expect(lerPremiacao(disputa, { [id(101)]: { colocacao: "2", valor: "10" }, [id(102)]: { colocacao: "1", valor: "10" }, [id(103)]: { colocacao: "3", valor: "12.5" } }).erros).toEqual(["LD-1: a campeã precisa ficar em primeiro lugar.", "LD-2: o primeiro lugar é da equipe campeã.", "LD-3: digite o valor em reais, como 500 ou 500,00. Só troféu? Digite 0."]);
  });
  it("deixa assinar as demais colocações depois, sem repetir quem já tem prêmio", () => {
    const depois = { campeao_inscricao_id: id(101), equipes: [equipe(1, { colocacao: 1, valor_centavos: 100, acordo_racha: false }), equipe(2)] };
    expect(lerPremiacao(depois, { [id(101)]: { colocacao: "1", valor: "5" }, [id(102)]: { colocacao: "2", valor: "5" } })).toEqual({ erros: [], colocacoes: [{ inscricao_id: id(102), colocacao: 2, valor_centavos: 500 }] });
    expect(lerPremiacao(depois, {}).erros).toEqual(["Informe pelo menos uma equipe."]);
    expect(lerPremiacao({ campeao_inscricao_id: null, equipes: [equipe(2)] }, { [id(102)]: { colocacao: "1", valor: "5" } }).erros).toEqual(["LD-2: o primeiro lugar já foi dividido no acordo de racha."]);
  });
});

describe("auditoria legível", () => {
  it("troca o nome técnico do campo pelo nome que a pessoa conhece", () => {
    expect(nomeCampo("valor_inscricao_centavos")).toBe("inscrição");
    expect(nomeCampo("premiacoes.0.colocacao")).toBe("prêmios › 1 › colocação");
    expect(nomeCampo("campo_que_nao_conhecemos")).toBe("campo que nao conhecemos");
  });
  it("mostra dinheiro, data e situação sem código de sistema", () => {
    expect(valorCampo("valor_inscricao_centavos", "15050")).toMatch(/^R\$\s150,50$/);
    expect(valorCampo("status", "EM_ANDAMENTO")).toBe("em andamento");
    expect(valorCampo("porteira_aberta", "false")).toBe("não");
    expect(valorCampo("nome", null)).toBe("vazio");
    expect(valorCampo("nome", "MTG")).toBe("MTG");
    expect(valorCampo("data_inicio", "2026-12-22T11:00:00.000Z")).not.toContain("T11");
  });
});
