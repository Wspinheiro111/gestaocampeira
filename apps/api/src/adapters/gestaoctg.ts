import { z } from "zod";
import { cnpjSchema, cpfSchema, ctgExternoIdSchema, dateCivilSchema, emailSchema, generoSchema, UFS } from "@gestao-campeira/contracts";
import type { CtgEncontrado } from "@gestao-campeira/contracts";

/*
 * Consulta ao GestãoCTG, o sistema em que o CTG cuida do quadro social. Daqui só se lê: nada é escrito lá.
 * POST até para consultar, porque CNPJ, e-mail e CPF em endereço acabam em registro de acesso.
 *   /api/integracoes/campeira/ctgs       {cnpj} | {email} | {id}  →  {ctgs: [{id, nome, cnpj, cidade, uf, autorizado, patroes: [{nome, email}]}]}
 *   /api/integracoes/campeira/lacadores  {ctg_id, depois}         →  {lacadores: [{id, nome, cpf, data_nascimento, genero}], proximo, menores_omitidos}
 * Quem libera cada CTG é o patrão dele, do lado de lá. Sem isso, `patroes` vem vazio e `lacadores` responde 403.
 * Menor de 18 anos nunca vem: só entra na conta. Por isso uma página pode vir curta ou vazia e ainda ter a próxima.
 * 401: senha errada ou integração desligada lá. 410: o CTG não existe mais ou foi desativado. 429: senhas erradas demais em 15 minutos.
 */
const LOCAIS: readonly string[] = ["localhost", "127.0.0.1", "[::1]"], PRAZO_MS = 15_000, MAIOR_LISTA = 50, MAIOR_PAGINA = 1_000, MAIS_PAGINAS = 200;
/** Com a senha recusada, insistir só gasta as 20 tentativas que o outro lado aceita em 15 minutos. Uma por minuto nunca chega lá. */
const PAUSAS_MS = new Map([[401, 60_000], [429, 15 * 60_000]]);
export const gestaoctgConfigSchema = z.strictObject({
  url: z.url({ abort: true }).refine((valor) => {
    const { protocol, hostname, username, password, origin } = new URL(valor);
    return valor === origin && !username && !password && (protocol === "https:" || (protocol === "http:" && LOCAIS.includes(hostname)));
  }, "O endereço do GestãoCTG deve usar HTTPS e não pode ter caminho."),
  // A mesma exigência do outro lado: comprida e variada. Repetição como "aaaa…" passaria só pelo tamanho.
  segredo: z.string().min(32, "A senha da ligação com o GestãoCTG precisa de 32 caracteres ou mais.").refine((valor) => new Set(valor).size >= 10, "A senha da ligação com o GestãoCTG precisa ser variada. Gere com: openssl rand -hex 32"),
});
export type ConfiguracaoGestaoCtg = z.infer<typeof gestaoctgConfigSchema>;

/** Falha na consulta. A mensagem não traz o endereço nem a resposta do outro sistema. */
export class FalhaGestaoCtg extends Error {
  constructor(mensagem: string, /** O patrão não autorizou o Gestão Campeira do lado de lá, ou retirou a autorização. */ readonly semAutorizacao = false) { super(mensagem); }
}
export type CtgExterno = Omit<CtgEncontrado, "ligado_a">;
export type Lacador = { cpf: string; nome: string; data_nascimento: string | null; genero: "M" | "F" | null };
export interface GestaoCtgAdapter {
  procurar(por: { cnpj: string } | { email: string } | { id: string }): Promise<CtgExterno[]>;
  /** Todos os laçadores maiores de idade do CTG. Quem está lá sem CPF válido fica de fora e entra na conta de `sem_cpf`. */
  lacadores(ctgId: string, parar?: AbortSignal): Promise<{ lacadores: Lacador[]; sem_cpf: number; menores: number }>;
}

/** Lá quase tudo é opcional e gravado como a pessoa digitou: o que não serve vira nulo, sem derrubar o resto. */
const ouNulo = <T>(schema: z.ZodType<T>) => z.unknown().transform((valor) => schema.safeParse(valor).data ?? null);
const idExterno = z.union([z.string(), z.number().int().safe()]).transform(String).pipe(ctgExternoIdSchema);
const nome = z.string().transform((texto) => texto.replace(/\s+/g, " ").trim().slice(0, 120)).pipe(z.string().min(1));
const cidade = z.string().transform((texto) => texto.replace(/\s+/g, " ").trim().slice(0, 80)).pipe(z.string().min(1));
const uf = z.string().transform((texto) => texto.trim().toUpperCase()).pipe(z.enum(UFS));
const cpf = z.string().transform((texto) => texto.replace(/\D/g, "")).pipe(cpfSchema);
const ctgsSchema = z.object({ ctgs: z.array(z.object({
  id: idExterno, nome, cnpj: ouNulo(cnpjSchema), cidade: ouNulo(cidade), uf: ouNulo(uf), autorizado: z.boolean(), patroes: z.array(z.object({ nome, email: ouNulo(emailSchema) })).max(MAIOR_LISTA),
}).transform((ctg) => ctg.autorizado ? ctg : { ...ctg, patroes: [] })).max(MAIOR_LISTA) });
const paginaSchema = z.object({
  lacadores: z.array(z.object({ nome: ouNulo(nome), cpf: ouNulo(cpf), data_nascimento: ouNulo(dateCivilSchema), genero: ouNulo(generoSchema) })).max(MAIOR_PAGINA),
  proximo: z.string().min(1).max(100).nullable(), menores_omitidos: z.number().int().nonnegative().safe(),
});
const MOTIVOS = new Map([
  [400, "O GestãoCTG não aceitou o formato do pedido. Avise quem cuida do sistema."],
  [401, "O GestãoCTG recusou a consulta: a senha da ligação está errada ou a integração está desligada lá. Avise quem cuida do sistema."],
  [403, "O patrão do CTG ainda não autorizou o Gestão Campeira no GestãoCTG."],
  [404, "O GestãoCTG ainda não está na versão que conversa com este sistema."], [410, "Este CTG não está mais ativo no GestãoCTG."],
  [429, "O GestãoCTG bloqueou as consultas por causa de senha errada repetida. Espere 15 minutos e tente de novo."],
]);

export function criarGestaoCtg({ url, segredo }: ConfiguracaoGestaoCtg): GestaoCtgAdapter {
  let pausa: { ate: number; falha: FalhaGestaoCtg } | null = null;
  async function consultar<T>(caminho: string, pedido: object, formato: z.ZodType<T>, parar?: AbortSignal): Promise<T> {
    if (pausa && Date.now() < pausa.ate) throw pausa.falha;
    const prazo = AbortSignal.timeout(PRAZO_MS);
    let status: number, corpo: unknown;
    try {
      const resposta = await fetch(`${url}/api/integracoes/campeira/${caminho}`, { method: "POST", redirect: "error", signal: parar ? AbortSignal.any([prazo, parar]) : prazo, body: JSON.stringify(pedido),
        headers: { "content-type": "application/json", accept: "application/json", "user-agent": "GestaoCampeira", authorization: `Bearer ${segredo}` } });
      status = resposta.status;
      if (resposta.ok) corpo = await resposta.json(); else await resposta.body?.cancel();
    } catch { throw new FalhaGestaoCtg("Não foi possível falar com o GestãoCTG. Tente de novo em alguns minutos."); }
    if (status < 200 || status > 299) {
      const falha = new FalhaGestaoCtg(MOTIVOS.get(status) ?? `O GestãoCTG não conseguiu responder (HTTP ${status}). Tente de novo em alguns minutos.`, status === 403), espera = PAUSAS_MS.get(status);
      if (espera) pausa = { ate: Date.now() + espera, falha };
      throw falha;
    }
    const lido = formato.safeParse(corpo);
    if (!lido.success) throw new FalhaGestaoCtg("O GestãoCTG respondeu de um jeito que este sistema não entende. Avise quem cuida do sistema.");
    return lido.data;
  }
  return {
    procurar: async (por) => (await consultar("ctgs", por, ctgsSchema)).ctgs,
    async lacadores(ctgId, parar) {
      const porCpf = new Map<string, Lacador>();
      let depois: string | null = null, sem_cpf = 0, menores = 0;
      for (let pagina = 0; pagina < MAIS_PAGINAS; pagina++) {
        const { lacadores, proximo, menores_omitidos }: z.infer<typeof paginaSchema> = await consultar("lacadores", { ctg_id: ctgId, depois }, paginaSchema, parar);
        menores += menores_omitidos;
        for (const pessoa of lacadores) {
          if (!pessoa.cpf || !pessoa.nome) sem_cpf++;
          else if (!porCpf.has(pessoa.cpf)) porCpf.set(pessoa.cpf, { ...pessoa, cpf: pessoa.cpf, nome: pessoa.nome });
        }
        if (proximo === null) return { lacadores: [...porCpf.values()], sem_cpf, menores };
        if (proximo === depois) break;
        depois = proximo;
      }
      throw new FalhaGestaoCtg("A lista de laçadores do GestãoCTG não terminou de chegar. Avise quem cuida do sistema.");
    },
  };
}
