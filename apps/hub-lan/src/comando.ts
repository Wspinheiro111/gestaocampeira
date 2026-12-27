import { v7 } from "uuid";
import { z } from "zod";
import { uuidV7Schema } from "@gestao-campeira/contracts";

/*
 * Comandos de quem instala o computador do parque. Falam só com o Hub ligado na própria máquina, com a credencial que ele já usa.
 * Cada execução é um pedido novo: quem impede carga repetida é o Hub, que não mexe em rodeio que já esteja no banco.
 */
const recusaSchema = z.object({ erro: z.string() });

export async function pedirAoHub(rota: "bootstrap" | "recuperar", rodeioId: string | undefined, token = process.env.HUB_SYNC_TOKEN): Promise<unknown> {
  const rodeio = uuidV7Schema.safeParse(rodeioId);
  if (!rodeio.success) throw new Error("Informe o identificador do rodeio, como o painel mostra em Computador do parque.");
  if (!token) throw new Error("Falta HUB_SYNC_TOKEN, a mesma credencial com que o Hub foi ligado.");
  const lida = z.coerce.number().int().min(1).max(65_535).safeParse(process.env.HUB_PORT ?? "3444");
  if (!lida.success) throw new Error("HUB_PORT precisa ser um número de porta, como 3444.");
  const porta = lida.data;
  let resposta: Response;
  try {
    resposta = await fetch(`http://127.0.0.1:${porta}/api/v1/sync/${rota}/${rodeio.data}`, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify({ client_mutation_id: v7() }) });
  } catch { throw new Error(`O Hub não respondeu na porta ${porta}. Ligue o Hub neste computador e rode de novo.`); }
  const corpo: unknown = await resposta.json().catch(() => null);
  if (resposta.ok) return corpo;
  const recusa = recusaSchema.safeParse(corpo);
  throw new Error(recusa.success ? recusa.data.erro : `O Hub respondeu ${resposta.status}. Confira o registro dele e rode de novo.`);
}

/** Uma frase no terminal, em qualquer caso. O código de saída diz a quem automatiza se deu certo. */
export async function executar(comando: () => Promise<string>): Promise<void> {
  try { console.log(await comando()); }
  catch (erro) { console.error(erro instanceof Error ? erro.message : "O comando falhou."); process.exitCode = 1; }
}
