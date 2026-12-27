import { join } from "node:path";
import { z } from "zod";
import { criarEmail } from "../adapters/email.js";
import type { Email } from "../adapters/email.js";
import type { Nuvem } from "./ambiente.js";
import { gravar, lerSeExiste } from "./arquivos.js";
import { conferirNuvem } from "./conferencias.js";
import { copiar, ensaiar, lerEstadoCopias } from "./copia.js";
import { ITENS, aoLigar, avaliar, falhando, marcarAvisado, montarAviso } from "./vigia-regras.js";
import type { Situacoes } from "./vigia-regras.js";

const MINUTO = 60_000;
const COPIAR_A_CADA = 15 * MINUTO, ENSAIAR_A_CADA = 24 * 60 * MINUTO, REPETIR_ENSAIO = 60 * MINUTO, REPETIR_EMAIL = 5 * MINUTO, SINAL_A_CADA = 5 * MINUTO;

const situacaoSchema = z.object({ falhas: z.number().int(), acertos: z.number().int(), desde: z.string().nullable(), detalhe: z.string().nullable(), avisado_em: z.string().nullable() });
const estadoSchema = z.object({ conferido_em: z.string(), itens: z.partialRecord(z.enum(ITENS), situacaoSchema), email: z.object({ tentado_em: z.string(), erro: z.string().nullable() }).nullable() });
export type EstadoVigia = z.infer<typeof estadoSchema>;
const arquivoDoEstado = (nuvem: Nuvem): string => join(nuvem.estado, "vigia.json");
export async function lerEstadoVigia(nuvem: Nuvem): Promise<EstadoVigia | null> {
  const texto = await lerSeExiste(arquivoDoEstado(nuvem));
  return texto === null ? null : estadoSchema.parse(JSON.parse(texto));
}
const contar = (erro: unknown): string => erro instanceof Error ? erro.message : String(erro);
const registrar = (texto: string): void => { console.log(`${new Date().toISOString()} ${texto}`); };

/** Uma volta do vigia: confere, anota e manda o que faltar mandar. */
export async function conferirUmaVez(nuvem: Nuvem, email: Email | null, primeira = false): Promise<EstadoVigia> {
  const anterior = await lerEstadoVigia(nuvem), vistas = await conferirNuvem(nuvem, await lerEstadoCopias(nuvem)), conferencias = primeira ? aoLigar(vistas) : vistas, agora = new Date().toISOString();
  let itens: Situacoes = avaliar(anterior?.itens ?? {}, conferencias, agora), envio = anterior?.email ?? null;
  for (const item of ITENS) if (falhando(item, itens[item]) !== falhando(item, anterior?.itens[item])) registrar(falhando(item, itens[item]) ? `${item} com problema: ${itens[item]?.detalhe ?? ""}` : `${item} voltou ao normal.`);
  const aviso = montarAviso(itens, agora, new URL(nuvem.portal).host), esperando = envio?.erro != null && Date.parse(agora) - Date.parse(envio.tentado_em) < REPETIR_EMAIL;
  if (aviso && email && nuvem.avisarPara && !esperando) {
    try { await email.enviar({ para: nuvem.avisarPara, assunto: aviso.assunto, texto: aviso.texto }); itens = marcarAvisado(itens, aviso, agora); envio = { tentado_em: agora, erro: null }; registrar(`Aviso enviado: ${aviso.assunto}`); }
    catch (erro) { envio = { tentado_em: agora, erro: contar(erro) }; registrar(`O aviso por e-mail não saiu: ${contar(erro)}`); }
  }
  const estado: EstadoVigia = { conferido_em: agora, itens, email: envio };
  await gravar(arquivoDoEstado(nuvem), `${JSON.stringify(estado, null, 2)}\n`);
  return estado;
}
/** Quem está com problema, ou com aviso que não consegue sair, não dá sinal de vida: é a falta dele que faz o serviço de fora avisar. */
export const tudoBem = ({ itens, email }: EstadoVigia): boolean => ITENS.every((item) => !falhando(item, itens[item])) && !email?.erro;

/** Fica ligado o tempo todo. A cópia e o ensaio correm ao lado, porque podem demorar e as conferências não esperam por eles. */
export async function vigiar(nuvem: Nuvem, sinal: AbortSignal): Promise<void> {
  const email = nuvem.email ? criarEmail(nuvem.email) : null;
  if (!email || !nuvem.avisarPara) registrar("Sem SMTP_URL, EMAIL_FROM e VIGIA_EMAIL, os problemas só aparecem em: sudo nuvem situacao");
  if (!nuvem.externo) registrar("Sem COPIA_EXTERNA, as cópias ficam só neste servidor. Se ele se perder, elas se perdem junto.");
  let ultimaCopia = 0, ultimoEnsaio = 0, ultimoSinal = 0, copiando: Promise<void> | null = null, primeira = true;
  const cuidarDasCopias = async (): Promise<void> => {
    ultimaCopia = Date.now();
    try { for (const { cofre, erro } of await copiar(nuvem)) registrar(erro ? `Cópia ${cofre} falhou: ${erro}` : `Cópia ${cofre} guardada.`); }
    catch (erro) { registrar(`Cópia falhou: ${contar(erro)}`); return; }
    const { ensaio } = await lerEstadoCopias(nuvem);
    if (Date.now() - Date.parse(ensaio.em ?? "1970-01-01T00:00:00.000Z") < ENSAIAR_A_CADA || Date.now() - ultimoEnsaio < REPETIR_ENSAIO) return;
    ultimoEnsaio = Date.now();
    try { const foto = await ensaiar(nuvem); registrar(`Ensaio de volta feito com a cópia de ${foto.criada_em}.`); } catch (erro) { registrar(`Ensaio de volta falhou: ${contar(erro)}`); }
  };
  try {
    while (!sinal.aborted) {
      const comeco = Date.now();
      if (!copiando && comeco - ultimaCopia >= COPIAR_A_CADA) copiando = cuidarDasCopias().catch((erro: unknown) => { registrar(`Falha nas cópias: ${contar(erro)}`); }).finally(() => { copiando = null; });
      try {
        const estado = await conferirUmaVez(nuvem, email, primeira); primeira = false;
        if (nuvem.sinal && tudoBem(estado) && comeco - ultimoSinal >= SINAL_A_CADA) {
          const resposta = await fetch(nuvem.sinal, { signal: AbortSignal.timeout(10_000) }); await resposta.body?.cancel();
          if (resposta.ok) ultimoSinal = comeco; else registrar(`O sinal de vida foi recusado com ${resposta.status}.`);
        }
      } catch (erro) { registrar(`Falha nas conferências: ${contar(erro)}`); }
      await new Promise<void>((resolver) => {
        const fim = (): void => { clearTimeout(relogio); sinal.removeEventListener("abort", fim); resolver(); }, relogio = setTimeout(fim, Math.max(0, comeco + MINUTO - Date.now()));
        sinal.addEventListener("abort", fim);
      });
    }
    await copiando;
  } finally { email?.fechar(); }
}
