import { afterEach, describe, expect, it } from "vitest";
import { entidadeCadastroSchema, entidadeGravadaSchema } from "@gestao-campeira/contracts";
import { v7 } from "uuid";
import { convite, entidadeExigeMotivo, entidadeNova, exemploDaTaxa, formularioDaEntidade, lerBuscaCtg, lerEntidade, lerNovaEntidade, lerPatrao, mostrarCnpj, preencherDoCtg, preencherPatrao, quemRegistrou, situacaoDoPatrao } from "../src/lib/entidade";
import { esquecerSessao, passarSessao, sessaoRecente } from "../src/lib/sessao-recente";

const gravada = (mudancas: object = {}) => entidadeGravadaSchema.parse({ id: v7(), nome_entidade: "CTG Querência da Serra", slug: "ctg-querencia-da-serra", cnpj: "11222333000181", regiao_tradicionalista: "3ª RT", cidade: "Vacaria", uf: "RS",
  modelo_cobranca_padrao: "SPLIT_COM_PISO", piso_minimo_rodeio_centavos: 40000, taxa_split_padrao_bps: 450, repassar_taxa_competidor: 1, ativo: 1, created_at: "2026-12-25T10:00:00.000Z", updated_at: "2026-12-25T10:00:00.000Z", ...mudancas });
const cadastroDe = (entidade: ReturnType<typeof gravada>) => { const { id: _id, ativo: _a, created_at: _c, updated_at: _u, ...cadastro } = entidade; return entidadeCadastroSchema.parse(cadastro); };

describe("cadastro do CTG", () => {
  it("lê o formulário e devolve o mesmo cadastro que está gravado", () => {
    expect(formularioDaEntidade(gravada())).toMatchObject({ cnpj: "11.222.333/0001-81", taxa: "4,5", piso: "400,00", repassar: true });
    expect(lerEntidade(formularioDaEntidade(gravada()))).toEqual({ dados: cadastroDe(gravada()), erros: {} });
    expect(lerEntidade(formularioDaEntidade(gravada({ cnpj: null, regiao_tradicionalista: null }))).dados).toMatchObject({ cnpj: null, regiao_tradicionalista: null });
  });
  it("aponta cada falta no campo certo, do CTG e do patrão", () => {
    const { dados, erros } = lerNovaEntidade({ ...entidadeNova(), cnpj: "11.222.333/0001-82", taxa: "45", piso: "abc" });
    expect(dados).toBeNull();
    expect(Object.keys(erros).sort()).toEqual(["entidade.cidade", "entidade.cnpj", "entidade.nome_entidade", "entidade.piso_minimo_rodeio_centavos", "entidade.slug", "entidade.taxa_split_padrao_bps", "patrao.email", "patrao.nome"]);
    expect(Object.values(erros).join(" ")).not.toMatch(/Invalid|expected|Too /);
  });
  it("aceita CNPJ com letra e guarda sem pontuação", () => {
    const { dados } = lerEntidade({ ...formularioDaEntidade(gravada()), cnpj: "12.abc.345/01de-35" });
    expect(dados?.cnpj).toBe("12ABC34501DE35"); expect(mostrarCnpj("12ABC34501DE35")).toBe("12.ABC.345/01DE-35");
  });
  it("procura no GestãoCTG pelo que foi digitado, CNPJ ou e-mail", () => {
    expect([" 11.222.333/0001-81 ", "12.abc.345/01de-35", " Patrao@CTG.com.br "].map(lerBuscaCtg)).toEqual([{ cnpj: "11222333000181" }, { cnpj: "12ABC34501DE35" }, { email: "patrao@ctg.com.br" }]);
    expect(["", "CTG Porteira", "11.222.333/0001-82", "patrao@"].map(lerBuscaCtg)).toEqual([null, null, null, null]);
  });
  it("preenche o cadastro com o que veio do GestãoCTG, sem apagar o que lá está em branco nem escolher entre dois patrões", () => {
    const [antenor, iara] = [{ nome: "Seu Antenor", email: "antenor@porteira.com.br" }, { nome: "Dona Iara", email: null }];
    const completo = { id: "41", nome: "CTG Porteira do Pago", cnpj: "11222333000181", cidade: "Vacaria", uf: "SC" as const, autorizado: true, patroes: [antenor], ligado_a: null };
    const lido = lerNovaEntidade({ ...entidadeNova(), piso: "600", ...preencherDoCtg(completo) });
    expect(lido.erros).toEqual({});
    expect(lido.dados).toMatchObject({ entidade: { nome_entidade: "CTG Porteira do Pago", slug: "ctg-porteira-do-pago", cnpj: "11222333000181", cidade: "Vacaria", uf: "SC", piso_minimo_rodeio_centavos: 60000 }, patrao: antenor });
    const pobre = { ...entidadeNova(), cidade: "Bom Jesus", cnpj: "digitado", patrao_nome: "Digitado", ...preencherDoCtg({ ...completo, cnpj: null, cidade: null, uf: null, patroes: [antenor, iara] }) };
    expect(pobre).toMatchObject({ nome: "CTG Porteira do Pago", cidade: "Bom Jesus", cnpj: "digitado", uf: entidadeNova().uf, patrao_nome: "Digitado" });
    expect({ ...pobre, ...preencherPatrao(iara) }).toMatchObject({ patrao_nome: "Dona Iara", patrao_email: "" });
  });
  it("só pede motivo quando muda o acordo ou a identificação", () => {
    const atual = gravada(), mesma = cadastroDe(atual);
    expect(entidadeExigeMotivo(atual, { ...mesma, cidade: "Bom Jesus" })).toBe(false);
    expect(entidadeExigeMotivo(atual, { ...mesma, taxa_split_padrao_bps: 300 })).toBe(true);
    expect(entidadeExigeMotivo(atual, { ...mesma, cnpj: null })).toBe(true);
  });
  it("mostra o que a taxa representa em dinheiro", () => {
    expect(exemploDaTaxa("4,5").replace(/\s/g, " ")).toBe("Numa inscrição de R$ 100,00, a plataforma fica com R$ 4,50."); expect(exemploDaTaxa("quatro")).toBe("");
  });
});

describe("acesso do patrão", () => {
  it("diz em que pé está cada um", () => {
    const quando = () => "28/12, 10:00", pessoa = { ativo: 1 as const, tem_senha: false, link_ate: null };
    expect(situacaoDoPatrao({ ...pessoa, tem_senha: true }, quando)).toEqual({ texto: "Com senha", ok: true });
    expect(situacaoDoPatrao({ ...pessoa, link_ate: "2026-12-28T13:00:00.000Z" }, quando)).toEqual({ texto: "Convite aberto até 28/12, 10:00", ok: false });
    expect(situacaoDoPatrao(pessoa, quando).texto).toBe("Sem senha e sem convite aberto");
    expect(situacaoDoPatrao({ ...pessoa, ativo: 0, tem_senha: true }, quando)).toEqual({ texto: "Sem acesso", ok: false });
  });
  it("escreve a mensagem com o link sozinho na última linha", () => {
    const texto = convite({ tipo: "CONVITE" }, "Ana", "https://exemplo.com.br/acesso#abc", "28/12, 10:00");
    expect(texto.split("\n").at(-1)).toBe("https://exemplo.com.br/acesso#abc"); expect(texto).toMatch(/^Ana, .*uma vez só e vale até 28\/12, 10:00\./);
    expect(convite({ tipo: "REDEFINIR_SENHA" }, "Ana", "x", "y")).toContain("senha nova");
  });
  it("confere nome e e-mail e diz quem registrou cada ação", () => {
    expect(lerPatrao({ nome: "Ana Souza", email: " Ana@Exemplo.com.br " }).dados).toEqual({ nome: "Ana Souza", email: "ana@exemplo.com.br" }); expect(Object.keys(lerPatrao({ nome: "", email: "ana" }).erros).sort()).toEqual(["email", "nome"]);
    expect(quemRegistrou({ por: "Ana", origem: "ENTIDADE", acao: "PARAR_LACADORES" })).toBe("Ana (patronagem)"); expect(quemRegistrou({ por: null, origem: "COMANDO", acao: "GERAR_LINK_ACESSO" })).toBe("Comando no servidor");
    expect(["SITUACAO_CONTA_RECEBIMENTO", "LACADORES_SEM_AUTORIZACAO"].map((acao) => quemRegistrou({ por: null, origem: "PROVEDOR", acao }))).toEqual(["Aviso do provedor de pagamento", "Resposta do GestãoCTG"]);
  });
});

describe("sessão de quem acabou de criar a senha", () => {
  afterEach(esquecerSessao);
  it("só serve ao painel que aceita aquela função e some depois de usada", () => {
    const sessao = { token: "t", base: "https://nuvem.exemplo", servico: "NUVEM" as const, usuario: v7(), papel: "PATRAO" as const };
    passarSessao(sessao); expect(sessaoRecente(["SUPER_ADMIN"])).toBeNull(); expect(sessaoRecente(["PATRAO", "TESOUREIRO"])).toBe(sessao);
    esquecerSessao(); expect(sessaoRecente(["PATRAO"])).toBeNull();
  });
});
