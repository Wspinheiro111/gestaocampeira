import { z } from "zod";
import { calculateAgeOnDate, cnpjSchema, cpfSchema, ctgExternoIdSchema, dateCivilSchema, emailSchema, generoSchema, UFS } from "@gestao-campeira/contracts";
import type { CtgEncontrado } from "@gestao-campeira/contracts";
import { hojeEmBrasilia } from "../rodeios/mutacao.js";

/*
 * Consulta ao GestãoCTG, o sistema em que o CTG cuida do quadro social. Daqui só se lê: nada é escrito lá.
 * POST até para consultar, porque CNPJ, e-mail e CPF em endereço acabam em registro de acesso.
 *   /api/integracoes/campeira/ctgs       {cnpj} | {email} | {id}  →  {ctgs: [{id, nome, cnpj, cidade, uf, autorizado, patroes: [{nome, email}]}]}
 *   /api/integracoes/campeira/lacadores  {ctg_id, depois}         →  {lacadores: [{id, nome, cpf, data_nascimento, genero}], proximo, omitidos_sem_maioridade}
 * Quem libera cada CTG é o patrão dele, do lado de lá. Sem isso, `patroes` vem vazio e `lacadores` responde 403.
 * Só vem quem tem 18 anos confirmados. Menor, juvenil, sem data de nascimento, com data inválida ou com datas diferentes entre laçador e sócio
 * só entra na conta, para a secretaria preencher à mão: não é erro. Por isso uma página pode vir curta ou vazia e ainda ter a próxima.
 * Os 18 anos são conferidos de novo aqui: se vier alguém que não devia, a pessoa também só entra na conta, e nada dela é guardado.
 * 401: senha errada, ou senha principal ainda não configurada lá (a anterior só vale junto com ela). 410: o CTG não existe mais ou foi desativado.
 * 429: senhas erradas demais em 15 minutos. A resposta diz em `Retry-After` quanto falta.
 */
const LOCAIS: readonly string[] = ["localhost", "127.0.0.1", "[::1]"], PRAZO_MS = 15_000, MAIOR_LISTA = 50, MAIOR_PAGINA = 1_000, MAIS_PAGINAS = 200, MINUTO_MS = 60_000;
/** Com a senha recusada, insistir só gasta as 20 tentativas que o outro lado aceita em 15 minutos. Uma por minuto nunca chega lá. */
const PAUSA_SENHA_MS = MINUTO_MS, PAUSA_BLOQUEIO_MS = 15 * MINUTO_MS, MAIOR_PAUSA_MS = 60 * MINUTO_MS;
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
export type Lacador = { cpf: string; nome: string; data_nascimento: string; genero: "M" | "F" | null };
export interface GestaoCtgAdapter {
  procurar(por: { cnpj: string } | { email: string } | { id: string }): Promise<CtgExterno[]>;
  /** Todos os laçadores que o CTG tem com 18 anos confirmados. Quem está lá sem CPF válido fica de fora e entra na conta de `sem_cpf`. */
  lacadores(ctgId: string, parar?: AbortSignal): Promise<{ lacadores: Lacador[]; sem_cpf: number; /** Não enviados, ou descartados aqui, por falta de maioridade confirmada. */ sem_maioridade: number }>;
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
  proximo: z.string().min(1).max(100).nullable(), omitidos_sem_maioridade: z.number().int().nonnegative().safe(),
});
const adulto = (nascimento: string, hoje: string) => nascimento <= hoje && calculateAgeOnDate(nascimento, hoje) >= 18;
const MOTIVOS = new Map([
  [400, "O GestãoCTG não aceitou o formato do pedido. Avise quem cuida do sistema."],
  [401, "O GestãoCTG recusou a consulta: a senha da ligação está errada ou ainda não foi configurada lá. Avise quem cuida do sistema."],
  [403, "O patrão do CTG ainda não autorizou o Gestão Campeira no GestãoCTG."],
  [404, "O GestãoCTG ainda não está na versão que conversa com este sistema."], [410, "Este CTG não está mais ativo no GestãoCTG."],
]);
function falhaPara(status: number, esperaMs = 0): FalhaGestaoCtg {
  if (status !== 429) return new FalhaGestaoCtg(MOTIVOS.get(status) ?? `O GestãoCTG não conseguiu responder (HTTP ${status}). Tente de novo em alguns minutos.`, status === 403);
  const minutos = Math.max(1, Math.ceil(esperaMs / MINUTO_MS));
  return new FalhaGestaoCtg(`O GestãoCTG bloqueou as consultas por causa de senha errada repetida. Espere ${minutos === 1 ? "um minuto" : `${minutos} minutos`} e tente de novo.`);
}
/** `Retry-After` vem em segundos ou como data. O que não se entende é como se não tivesse vindo, e ninguém para esta ligação por mais de uma hora. */
function esperaPedida(valor: string | null): number | null {
  if (valor === null) return null;
  const espera = /^\d+$/.test(valor.trim()) ? Number(valor) * 1000 : Date.parse(valor) - Date.now();
  return espera > 0 ? Math.min(espera, MAIOR_PAUSA_MS) : null;
}

export function criarGestaoCtg({ url, segredo }: ConfiguracaoGestaoCtg): GestaoCtgAdapter {
  let pausa: { ate: number; status: number } | null = null;
  async function consultar<T>(caminho: string, pedido: object, formato: z.ZodType<T>, parar?: AbortSignal): Promise<T> {
    if (pausa && Date.now() < pausa.ate) throw falhaPara(pausa.status, pausa.ate - Date.now());
    const prazo = AbortSignal.timeout(PRAZO_MS);
    let status: number, corpo: unknown, espera = 0;
    try {
      const resposta = await fetch(`${url}/api/integracoes/campeira/${caminho}`, { method: "POST", redirect: "error", signal: parar ? AbortSignal.any([prazo, parar]) : prazo, body: JSON.stringify(pedido),
        headers: { "content-type": "application/json", accept: "application/json", "user-agent": "GestaoCampeira", authorization: `Bearer ${segredo}` } });
      status = resposta.status;
      if (status === 401) espera = PAUSA_SENHA_MS;
      if (status === 429) espera = esperaPedida(resposta.headers.get("retry-after")) ?? PAUSA_BLOQUEIO_MS;
      if (resposta.ok) corpo = await resposta.json(); else await resposta.body?.cancel();
    } catch { throw new FalhaGestaoCtg("Não foi possível falar com o GestãoCTG. Tente de novo em alguns minutos."); }
    if (status < 200 || status > 299) {
      if (espera) pausa = { ate: Date.now() + espera, status };
      throw falhaPara(status, espera);
    }
    const lido = formato.safeParse(corpo);
    if (!lido.success) throw new FalhaGestaoCtg("O GestãoCTG respondeu de um jeito que este sistema não entende. Avise quem cuida do sistema.");
    return lido.data;
  }
  return {
    procurar: async (por) => (await consultar("ctgs", por, ctgsSchema)).ctgs,
    async lacadores(ctgId, parar) {
      // Nulo é o CPF que apareceu sem 18 anos confirmados: uma repetição dele, em qualquer página, não o traz de volta.
      const porCpf = new Map<string, Lacador | null>(), hoje = hojeEmBrasilia(new Date().toISOString());
      let depois: string | null = null, sem_cpf = 0, sem_maioridade = 0;
      for (let pagina = 0; pagina < MAIS_PAGINAS; pagina++) {
        const { lacadores, proximo, omitidos_sem_maioridade }: z.infer<typeof paginaSchema> = await consultar("lacadores", { ctg_id: ctgId, depois }, paginaSchema, parar);
        sem_maioridade += omitidos_sem_maioridade;
        for (const pessoa of lacadores) {
          const { cpf, nome, data_nascimento, genero } = pessoa;
          if (!cpf || !nome) { sem_cpf++; continue; }
          const conhecido = porCpf.get(cpf);
          if (!data_nascimento || !adulto(data_nascimento, hoje) || (conhecido && conhecido.data_nascimento !== data_nascimento)) porCpf.set(cpf, null);
          else if (conhecido === undefined) porCpf.set(cpf, { cpf, nome, data_nascimento, genero });
        }
        if (proximo === null) {
          const lista = [...porCpf.values()].filter((pessoa) => pessoa !== null);
          return { lacadores: lista, sem_cpf, sem_maioridade: sem_maioridade + porCpf.size - lista.length };
        }
        if (proximo === depois) break;
        depois = proximo;
      }
      throw new FalhaGestaoCtg("A lista de laçadores do GestãoCTG não terminou de chegar. Avise quem cuida do sistema.");
    },
  };
}
