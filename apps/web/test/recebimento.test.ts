import { describe, expect, it } from "vitest";
import { cobrancaTesteSchema, contaRecebimentoSchema, recebimentoSchema } from "@gestao-campeira/contracts";
import { v7 } from "uuid";
import { caiuALigacao, contaNova, etapasDaConta, lembretesDaConta, lerAbertura, lerCarteira, lerEmailDoTeste, lerLigacao, podeAbrir, podeConfirmar, podeTestar, quadroDaConta, quadroDoTeste, resumoDaConta, ritmo, taxaDoTeste, testeEncerrado, voltaDoMercadoPago } from "../src/lib/recebimento";

const conta = (mudancas: object = {}) => contaRecebimentoSchema.parse({ id: v7(), provedor: "ASAAS", ligacao: null, origem: "ABERTA", pedido: "PRONTA", carteira: "0b7c1d52-6a0e-4a53-8a4e-3f1f9f0c2d11", email: "tesouraria@ctg.com.br", situacao: "PENDENTE", dados_comerciais: null, conta_bancaria: null, documentos: null,
  confirmacao_anual: null, encerra_em: null, criada_em: "2026-12-25T10:00:00.000Z", ...mudancas });
const teste = (mudancas: object = {}) => cobrancaTesteSchema.parse({ id: v7(), status: "ABERTA", valor_centavos: 500, repasse_centavos: 301, liquido_centavos: null, pix_copia_e_cola: "0002", vence_em: "2026-12-26", criada_em: "2026-12-25T10:00:00.000Z", paga_em: null, repasse: null, ...mudancas });
const preenchido = { ...contaNova(null), email: " Tesouraria@CTG.com.br ", celular: "(55) 99999-1234", faturamento: "5.000,00", cep: "98.800-000", endereco: "Estrada do Rincão", numero: "S/N", bairro: "Interior", aceite: true, senha: "galpao" };

describe("conta de recebimento do CTG", () => {
  it("lê o pedido de abertura do jeito que se digita", () => {
    expect(lerAbertura(preenchido)).toEqual({ erros: {}, dados: { aceite: true, senha: "galpao",
      conta: { tipo_empresa: "ASSOCIACAO", email: "tesouraria@ctg.com.br", celular: "55999991234", faturamento_mensal_centavos: 500_000, cep: "98800000", endereco: "Estrada do Rincão", numero: "S/N", complemento: null, bairro: "Interior" } } });
  });
  it("aponta cada falta no campo certo, em português, inclusive a autorização", () => {
    const { dados, erros } = lerAbertura(contaNova(null));
    expect(dados).toBeNull();
    expect(Object.keys(erros).sort()).toEqual(["aceite", "conta.bairro", "conta.celular", "conta.cep", "conta.email", "conta.endereco", "conta.faturamento_mensal_centavos", "conta.numero", "senha"]);
    expect(Object.values(erros).join(" ")).not.toMatch(/Invalid|expected|Too /);
  });
  it("aceita só o Wallet ID, nunca uma chave de API no lugar dele", () => {
    expect(lerCarteira({ carteira: " 0B7C1D52-6A0E-4A53-8A4E-3F1F9F0C2D11 ", senha: "x" }).dados?.carteira).toBe("0b7c1d52-6a0e-4a53-8a4e-3f1f9f0c2d11");
    expect(Object.keys(lerCarteira({ carteira: "$aact_hmlg_000", senha: "x" }).erros)).toEqual(["carteira"]);
  });
  it("devolve o e-mail do pedido que não terminou e mais nada", () => {
    expect(contaNova(conta({ pedido: "FALHOU", carteira: null }))).toEqual({ ...contaNova(null), email: "tesouraria@ctg.com.br" });
    expect(contaNova(conta({ origem: "INFORMADA" })).email).toBe("");
  });

  it("diz primeiro se o dinheiro entra, e o que falta quando não entra", () => {
    const titulo = (mudancas: object, recebe = false) => quadroDaConta(conta(mudancas), recebe).titulo;
    expect(titulo({ situacao: "APROVADA" }, true)).toBe("O CTG já recebe pela internet");
    expect(titulo({})).toBe("Falta o Asaas aprovar a conta");
    expect(quadroDaConta(conta(), false).texto).toContain("e-mail para tesouraria@ctg.com.br");
    expect(titulo({ origem: "INFORMADA", email: null })).toBe("Falta provar que o dinheiro chega");
    expect(titulo({ situacao: "RECUSADA" })).toBe("O Asaas recusou a conta");
    expect(titulo({ situacao: "APROVADA", confirmacao_anual: "VENCIDA" })).toBe("Os dados da conta venceram no Asaas");
    expect(titulo({ situacao: "ENCERRADA", confirmacao_anual: "VENCIDA" })).toBe("O Asaas encerrou esta conta");
  });
  it("mostra as partes em análise só depois do primeiro aviso", () => {
    expect(etapasDaConta(conta())).toEqual([]);
    expect(etapasDaConta(conta({ dados_comerciais: "APROVADA", documentos: "RECUSADA" })).map(({ situacao, tom }) => [situacao, tom])).toEqual([["aprovado", "CERTO"], ["sem aviso ainda", "ESPERA"], ["recusado", "FALHA"]]);
  });
  it("lembra do prazo anual e do encerramento marcado mesmo com a conta aprovada", () => {
    expect(lembretesDaConta(conta({ situacao: "APROVADA" }))).toEqual([]);
    const avisos = lembretesDaConta(conta({ situacao: "APROVADA", confirmacao_anual: "VENCENDO", encerra_em: "2027-01-31" }));
    expect(avisos).toHaveLength(2); expect(avisos[1]).toContain("31/01/2027");
    expect(lembretesDaConta(conta({ situacao: "ENCERRADA", encerra_em: "2027-01-31" }))).toEqual([]);
  });
  it("só oferece o que o serviço aceita", () => {
    const casos = [null, conta({ pedido: "FALHOU", carteira: null }), conta(), conta({ origem: "ENCONTRADA" }), conta({ origem: "INFORMADA" }), conta({ situacao: "APROVADA" }), conta({ situacao: "APROVADA", confirmacao_anual: "VENCIDA" }), conta({ situacao: "ENCERRADA" })];
    expect(casos.map(podeAbrir)).toEqual([true, true, false, false, true, false, false, true]);
    expect(casos.map((item) => item !== null && podeTestar(item))).toEqual([false, false, false, true, true, true, true, false]);
    expect(casos.slice(2).map((item) => item !== null && podeConfirmar(item))).toEqual([true, true, true, false, true, false]);
  });

  it("conta o caminho da cobrança de teste, com a taxa que foi cobrada de verdade", () => {
    expect(quadroDoTeste(teste(), "ASAAS")).toMatchObject({ tom: "ESPERA", titulo: expect.stringMatching(/^Pague R\$\s5,00 pelo Pix abaixo$/) }); expect(quadroDoTeste(teste(), "ASAAS").texto).toMatch(/26\/12\/2026.*R\$\s3,01/);
    const paga = { status: "PAGA", paga_em: "2026-12-25T12:00:00.000Z", pix_copia_e_cola: null };
    expect(quadroDoTeste(teste(paga), "ASAAS").titulo).toBe("Pix pago, esperando o repasse");
    const feito = quadroDoTeste(teste({ ...paga, repasse: "FEITO", liquido_centavos: 401 }), "ASAAS"); expect(feito.tom).toBe("CERTO"); expect(feito.texto).toMatch(/R\$\s3,01 foram para a conta do CTG\. O Asaas ficou com R\$\s0,99 de taxa\.$/);
    expect(quadroDoTeste(teste({ ...paga, repasse: "RECUSADO" }), "ASAAS").tom).toBe("FALHA");
    expect(["CRIANDO", "FALHOU", "ABERTA", "VENCIDA", "PAGA", "CANCELADA"].map((status) => testeEncerrado(teste({ status })))).toEqual([false, true, false, true, true, true]); expect(testeEncerrado(null)).toBe(true);
  });
  it("avisa a administração quando a taxa real passa da reservada", () => {
    expect(taxaDoTeste(teste(), "ASAAS")).toBeNull();
    expect(taxaDoTeste(teste({ liquido_centavos: 401 }), "ASAAS")).toMatchObject({ faltou: false }); expect(taxaDoTeste(teste({ liquido_centavos: 301 }), "ASAAS")).toMatchObject({ faltou: false });
    const curta = taxaDoTeste(teste({ liquido_centavos: 250 }), "ASAAS"); expect(curta?.faltou).toBe(true); expect(curta?.texto).toMatch(/R\$\s2,50.*R\$\s1,99.*corrija/);
  });
  it("não diz que faltam documentos em conta que o Asaas não avisa", () => {
    expect(resumoDaConta(null)).toContain("ainda não ligou"); expect(resumoDaConta(conta({ pedido: "FALHOU", carteira: null }))).toContain("não terminou");
    expect(resumoDaConta(conta())).toContain("esperando os documentos"); expect(resumoDaConta(conta({ origem: "INFORMADA" }))).toMatch(/falta a cobrança de teste\.$/); expect(resumoDaConta(conta({ situacao: "APROVADA", confirmacao_anual: "VENCIDA" }))).toContain("venceram");
  });
  it("pergunta mais vezes enquanto há resposta a caminho", () => {
    const com = (partes: object) => ritmo(recebimentoSchema.parse({ modo: "CONTA", provedores: ["ASAAS"], recebe: false, tem_cnpj: true, conta: null, teste: null, ...partes }));
    expect([com({}), com({ conta: conta({ pedido: "CRIANDO", carteira: null }) }), com({ conta: conta(), teste: teste({ status: "CRIANDO" }) }), com({ conta: conta(), teste: teste() }), com({ conta: conta(), teste: teste({ status: "PAGA" }) }), com({ conta: conta(), teste: teste({ status: "PAGA", repasse: "FEITO" }) })])
      .toEqual(["NORMAL", "AGORA", "AGORA", "LOGO", "LOGO", "NORMAL"]);
  });

  const autorizada = (mudancas: object = {}) => conta({ provedor: "MERCADO_PAGO", origem: "AUTORIZADA", carteira: "123456789", ligacao: { situacao: "VALIDA", valida_ate: "2027-06-25T12:00:00.000Z" }, ...mudancas });
  it("acompanha a conta do Mercado Pago até a autorização cair", () => {
    const agora = Date.parse("2026-12-28T12:00:00.000Z"), caiu = autorizada({ situacao: "APROVADA", ligacao: { situacao: "RECONECTAR", valida_ate: "2027-06-25T12:00:00.000Z" } });
    expect(quadroDaConta(autorizada(), false).titulo).toBe("Falta provar que o dinheiro chega"); expect(quadroDaConta(autorizada({ situacao: "APROVADA" }), true).texto).toContain("esta conta do Mercado Pago");
    expect([caiuALigacao(autorizada()), caiuALigacao(caiu), caiuALigacao(conta())]).toEqual([false, true, false]);
    expect(quadroDaConta(caiu, false)).toMatchObject({ tom: "FALHA", texto: expect.stringContaining("Ligue a conta de novo") }); expect(resumoDaConta(caiu)).toContain("precisa ligar de novo");
    expect([podeTestar(autorizada()), podeTestar(caiu), podeAbrir(autorizada({ situacao: "APROVADA" })), podeConfirmar(autorizada())]).toEqual([true, false, true, false]);
    expect(lembretesDaConta(autorizada(), agora)).toEqual([]);
    expect(lembretesDaConta(autorizada({ ligacao: { situacao: "VALIDA", valida_ate: "2027-02-10T12:00:00.000Z" } }), agora)).toEqual([expect.stringContaining("Ligue a conta de novo até 10/02")]);
  });
  it("no teste do Mercado Pago, conta o que caiu de verdade e o centavo que prova a divisão", () => {
    const paga = { status: "PAGA", paga_em: "2026-12-25T12:00:00.000Z", pix_copia_e_cola: null, repasse_centavos: 494, liquido_centavos: 495 };
    expect(quadroDoTeste(teste({ repasse_centavos: 494 }), "MERCADO_PAGO").texto).toMatch(/taxa do Mercado Pago e R\$\s0,01 da plataforma/);
    expect(quadroDoTeste(teste({ ...paga, repasse: "FEITO" }), "MERCADO_PAGO").texto).toMatch(/R\$\s4,94 foram para a conta do CTG\. O Mercado Pago ficou com R\$\s0,05 de taxa\.$/);
    expect(quadroDoTeste(teste({ ...paga, repasse: "RECUSADO" }), "MERCADO_PAGO")).toMatchObject({ tom: "FALHA", titulo: "O Pix foi pago, mas sem a divisão com a plataforma" });
    expect(taxaDoTeste(teste(paga), "MERCADO_PAGO")).toMatchObject({ faltou: false }); expect(taxaDoTeste(teste({ ...paga, liquido_centavos: 480 }), "MERCADO_PAGO")).toMatchObject({ faltou: true, texto: expect.stringContaining("parte do CTG") });
  });
  it("só segue com senha, e-mail e a volta completa do Mercado Pago", () => {
    expect(Object.keys(lerLigacao({ senha: "" }).erros)).toEqual(["senha"]); expect(lerLigacao({ senha: "x" }).dados).toEqual({ senha: "x" });
    expect(Object.keys(lerEmailDoTeste({ email: "" }).erros)).toEqual(["email"]); expect(lerEmailDoTeste({ email: " Ana@Exemplo.com.br " }).dados).toEqual({ email: "ana@exemplo.com.br" });
    expect(voltaDoMercadoPago(new URLSearchParams("code=TG-1&state=abc"))).toEqual({ codigo: "TG-1", estado: "abc" });
    for (const busca of ["", "code=TG-1", "error=access_denied&state=abc"]) expect(voltaDoMercadoPago(new URLSearchParams(busca))).toBeNull();
  });
});
