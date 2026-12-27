/*
 * O que o vigia faz com o que viu. Aqui não há rede, disco nem e-mail: entra o que ele já sabia, o que acabou de conferir e a hora, e sai o que ele
 * passa a saber e a mensagem a mandar.
 */
export const ITENS = ["ENDERECO", "TELAS", "CERTIFICADO", "DISCO", "COPIA", "COPIA_EXTERNA", "ENSAIO"] as const;
export type Item = (typeof ITENS)[number];
export type Conferencia = { item: Item; ok: true } | { item: Item; ok: false; detalhe: string };
export type Situacao = { falhas: number; acertos: number; desde: string | null; detalhe: string | null; avisado_em: string | null };
export type Situacoes = Partial<Record<Item, Situacao>>;
export type Aviso = { assunto: string; texto: string; itens: Item[]; voltaram: Item[] };

/** A internet falha por instantes. O que depende dela só vira aviso na terceira conferência seguida, e só volta ao normal do mesmo jeito. */
const SEGUIDAS: Readonly<Record<Item, number>> = { ENDERECO: 3, TELAS: 3, CERTIFICADO: 3, DISCO: 1, COPIA: 1, COPIA_EXTERNA: 1, ENSAIO: 1 };
const LEMBRAR_MS = 24 * 3_600_000;
const NOMES: Readonly<Record<Item, string>> = {
  ENDERECO: "O sistema não responde na internet", TELAS: "As telas não abrem na internet", CERTIFICADO: "O endereço seguro está para vencer",
  DISCO: "O disco do servidor está enchendo", COPIA: "A cópia de segurança parou", COPIA_EXTERNA: "A cópia fora do servidor parou", ENSAIO: "A cópia guardada não foi conferida",
};
const FAZER: Readonly<Record<Item, string>> = {
  ENDERECO: "No servidor, rode: sudo nuvem situacao. Se ele estiver desligado, religue no painel da hospedagem. O computador do parque segue lançando a prova sem a nuvem.",
  TELAS: "No servidor, rode: sudo nuvem situacao e depois sudo nuvem registros telas.",
  CERTIFICADO: "O certificado se renova sozinho. Confira se o domínio ainda aponta para o servidor e se as portas 80 e 443 estão abertas. Depois rode: sudo nuvem registros entrada.",
  DISCO: "Aumente o disco no painel da hospedagem ou apague bancos antigos que você não precisa mais, na pasta de guardados que sudo nuvem situacao mostra.",
  COPIA: "No servidor, rode: sudo nuvem copiar. A mensagem diz o motivo.",
  COPIA_EXTERNA: "Confira se a conta onde as cópias ficam está ativa e com a chave certa. Depois rode: sudo nuvem copiar.",
  ENSAIO: "No servidor, rode: sudo nuvem ensaiar. Enquanto isso não passar, não conte com esta cópia.",
};
const hora = new Intl.DateTimeFormat("pt-BR", { timeZone: "America/Sao_Paulo", day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" });
export const quando = (instante: string): string => hora.format(new Date(instante)).replace(", ", " às ");

const minuscula = (frase: string): string => frase.charAt(0).toLowerCase() + frase.slice(1);
export const falhando = (item: Item, situacao: Situacao | undefined): boolean => situacao !== undefined && situacao.falhas >= SEGUIDAS[item];

/** O vigia liga junto com o resto. Na primeira volta, o que ainda está subindo não conta como queda: três trocas de configuração seguidas virariam um aviso falso. */
export const aoLigar = (conferencias: readonly Conferencia[]): Conferencia[] => conferencias.filter(({ item, ok }) => ok || SEGUIDAS[item] === 1);

/** Item que não foi conferido desta vez continua como estava. */
export function avaliar(anterior: Situacoes, conferencias: readonly Conferencia[], agora: string): Situacoes {
  const situacoes: Situacoes = { ...anterior };
  for (const conferencia of conferencias) {
    const { item } = conferencia, antes = anterior[item];
    if (conferencia.ok) {
      const acertos = (antes?.acertos ?? 0) + 1;
      // Já avisado como quebrado: só volta ao normal depois de acertar tantas vezes quantas precisou errar.
      situacoes[item] = antes && antes.avisado_em !== null && acertos < SEGUIDAS[item] ? { ...antes, acertos } : { falhas: 0, acertos, desde: antes?.avisado_em ? antes.desde : null, detalhe: null, avisado_em: antes?.avisado_em ?? null };
    } else situacoes[item] = { falhas: (antes?.falhas ?? 0) + 1, acertos: 0, desde: antes?.desde ?? agora, detalhe: conferencia.detalhe, avisado_em: antes?.avisado_em ?? null };
  }
  return situacoes;
}

/** A mensagem que falta mandar, se falta alguma: problema novo, problema que passou, ou o mesmo problema um dia depois. */
export function montarAviso(situacoes: Situacoes, agora: string, endereco: string): Aviso | null {
  const itens = ITENS.filter((item) => falhando(item, situacoes[item])), voltaram = ITENS.filter((item) => situacoes[item]?.falhas === 0 && situacoes[item].avisado_em !== null);
  const novos = itens.filter((item) => situacoes[item]?.avisado_em === null), antigos = itens.filter((item) => { const em = situacoes[item]?.avisado_em; return em != null && Date.parse(agora) - Date.parse(em) >= LEMBRAR_MS; });
  if (!novos.length && !antigos.length && !voltaram.length) return null;
  const partes = [`Gestão Campeira, ${endereco}, ${quando(agora)}.`];
  for (const item of itens) partes.push(`${NOMES[item]}, desde ${quando(situacoes[item]?.desde ?? agora)}.\n${situacoes[item]?.detalhe ?? ""}\nO que fazer: ${FAZER[item]}`);
  for (const item of voltaram) partes.push(`Resolvido: ${minuscula(NOMES[item])}. Estava assim desde ${quando(situacoes[item]?.desde ?? agora)}.`);
  if (itens.length) partes.push("Enquanto continuar assim, este aviso se repete uma vez por dia.");
  const [primeiro] = novos.length ? novos : itens;
  return { assunto: primeiro ? `Gestão Campeira: ${minuscula(NOMES[primeiro])}${itens.length > 1 ? ` e mais ${itens.length - 1}` : ""}` : "Gestão Campeira: tudo voltou ao normal", texto: `${partes.join("\n\n")}\n`, itens, voltaram };
}
/** Só depois que a mensagem saiu. Enquanto não sai, ela continua faltando. */
export function marcarAvisado(situacoes: Situacoes, { itens, voltaram }: Aviso, agora: string): Situacoes {
  const novas: Situacoes = { ...situacoes };
  for (const item of itens) { const atual = novas[item]; if (atual) novas[item] = { ...atual, avisado_em: agora }; }
  for (const item of voltaram) { const atual = novas[item]; if (atual) novas[item] = { ...atual, avisado_em: null, desde: null }; }
  return novas;
}
