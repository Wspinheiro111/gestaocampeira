import { describe, expect, it } from "vitest";
import { canchaEventEnvelopeSchema, centavosSchema, cpfSchema, dateCivilSchema, membrosParaRodeioSchema, sanitizePublicCompetidor, uuidV7Schema } from "../src/index.js";
const id = "018f7f11-0000-7000-8000-000000000001";
describe("Contratos da Etapa 1", () => {
  it("rejeita UUID fora da versão 7, datas impossíveis e centavos fracionados", () => {
    expect(uuidV7Schema.safeParse(id).success).toBe(true);
    expect(uuidV7Schema.safeParse(id.replace("7000", "4000")).success).toBe(false);
    expect(dateCivilSchema.safeParse("2026-02-30").success).toBe(false);
    expect(centavosSchema.safeParse(1.5).success).toBe(false);
    expect(cpfSchema.safeParse("11111111111").success).toBe(false);
  });
  it("valida menor na data do rodeio, incluindo aniversário de 18 anos", () => {
    const schema = membrosParaRodeioSchema({ dataInicio: "2026-12-14", exigeIdade: true, exigeResponsavel: false, tamanhoEquipe: 1, permiteTurboSimplificado: false });
    const member = { nome: "Pessoa de teste", cpf: "52998224725", data_nascimento: "2008-12-15" };
    expect(schema.safeParse([member]).success).toBe(false);
    expect(schema.safeParse([{ ...member, data_nascimento: "2008-12-14" }]).success).toBe(true);
    expect(schema.safeParse([{ ...member, consentimento: { responsavel_legal_nome: "Responsável de teste", responsavel_legal_cpf: "11144477735", consentimento_lgpd_em: "2026-12-04T00:00:00.000Z", consentimento_lgpd_versao: "1" } }]).success).toBe(true);
  });
  it("restringe o cadastro sem nascimento ao turbo fora de categorias etárias ou com responsável obrigatório", () => {
    const contexto = {
      dataInicio: "2026-12-14",
      exigeIdade: false,
      exigeResponsavel: false,
      tamanhoEquipe: 1,
      permiteTurboSimplificado: true,
    };
    const pessoa = { nome: "Pessoa de teste", cpf: "52998224725" };
    expect(membrosParaRodeioSchema(contexto).safeParse([pessoa]).success).toBe(true);
    for (const restricao of [{ exigeIdade: true }, { exigeResponsavel: true }, { permiteTurboSimplificado: false }]) {
      const resultado = membrosParaRodeioSchema({ ...contexto, ...restricao }).safeParse([pessoa]);
      expect(resultado.error?.issues).toMatchObject([{ path: [0, "data_nascimento"] }]);
    }
    const menor = { ...pessoa, data_nascimento: "2008-12-15" };
    expect(membrosParaRodeioSchema(contexto).safeParse([menor]).error?.issues).toMatchObject([{ path: [0, "consentimento"] }]);
    const consentimento = { responsavel_legal_nome: "Responsável de teste", responsavel_legal_cpf: pessoa.cpf, consentimento_lgpd_em: "2026-12-04T00:00:00.000Z", consentimento_lgpd_versao: "1" };
    expect(membrosParaRodeioSchema(contexto).safeParse([{ ...menor, consentimento }]).error?.issues).toMatchObject([{ path: [0, "consentimento"], message: "O responsável legal precisa ser outra pessoa." }]);
    expect(membrosParaRodeioSchema(contexto).safeParse([{ ...menor, consentimento: { ...consentimento, responsavel_legal_cpf: "11144477735" } }]).success).toBe(true);
  });
  it("só permite campos públicos por allowlist e mascara nome", () => {
    const input = { id, nome: "Pedro Henrique Silva", apelido_cancha: null, isMenor: true, mascarar_nome_publico: 1 as const, entidadeNome: "CTG", cidadeUf: "Santo Ângelo/RS", cpf: "52998224725", responsavel_legal_cpf: "11144477735", telefone_whatsapp: "000", email: "demo@example.invalid", data_nascimento: "2016-01-01" };
    expect(sanitizePublicCompetidor(input)).toEqual({ id, nomeExibicao: "Pedro H. S.", entidadeNome: "CTG", cidadeUf: "Santo Ângelo/RS" });
    expect(sanitizePublicCompetidor({ ...input, isMenor: false })).toEqual({ id, nomeExibicao: "Pedro H. S.", entidadeNome: "CTG", cidadeUf: "Santo Ângelo/RS" });
  });
  it("exige envelope e evento conhecidos", () => {
    const envelope = { client_mutation_id: id, device_id: "tablet", tenant_id: id, rodeio_id: id, actor_user_id: id, event_type: "JULGAMENTO_REGISTRADO", occurred_at: "2026-12-04T00:00:00.000Z", payload: { resultado: "POSITIVA" } };
    expect(canchaEventEnvelopeSchema.safeParse(envelope).success).toBe(true);
    expect(canchaEventEnvelopeSchema.safeParse({ ...envelope, event_type: "DESCONHECIDO" }).success).toBe(false);
    expect(canchaEventEnvelopeSchema.safeParse({ ...envelope, payload: { notJson: undefined } }).success).toBe(false);
    expect(canchaEventEnvelopeSchema.safeParse({ ...envelope, payload: { nested: { pin: "123456" } } }).success).toBe(false);
  });
});
