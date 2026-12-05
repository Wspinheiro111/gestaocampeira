import { calculateAgeOnDate, consentimentoLgpdSchema, dateCivilSchema } from "@gestao-campeira/contracts";

export { calculateAgeOnDate, sanitizePublicCompetidor } from "@gestao-campeira/contracts";

export function validarLgpdMenor(input: {
  dataNascimento: string | null;
  dataInicioRodeio: string;
  consentimento?: unknown;
  categoriaExigeNascimento: boolean;
  categoriaExigeResponsavel: boolean;
  permiteTurboSimplificado: boolean;
}) {
  const dataRodeio = dateCivilSchema.safeParse(input.dataInicioRodeio);
  if (!dataRodeio.success) return { valido: false, motivo: "Data de início do rodeio inválida." } as const;

  if (input.dataNascimento === null) {
    if (input.permiteTurboSimplificado && !input.categoriaExigeNascimento && !input.categoriaExigeResponsavel) {
      return { valido: true, idade: null } as const;
    }
    return { valido: false, motivo: "Informe a data de nascimento." } as const;
  }

  const dataNascimento = dateCivilSchema.safeParse(input.dataNascimento);
  if (!dataNascimento.success || dataNascimento.data > dataRodeio.data) {
    return { valido: false, motivo: "Data de nascimento inválida para o rodeio." } as const;
  }
  const idade = calculateAgeOnDate(dataNascimento.data, dataRodeio.data);
  if ((idade < 18 || input.categoriaExigeResponsavel) && !consentimentoLgpdSchema.safeParse(input.consentimento).success) {
    return { valido: false, motivo: "Informe CPF válido e aceite datado do responsável legal." } as const;
  }
  return { valido: true, idade } as const;
}
