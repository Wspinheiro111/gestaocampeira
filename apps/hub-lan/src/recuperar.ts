import { v7 } from "uuid";
import { z } from "zod";
import { uuidV7Schema } from "@gestao-campeira/contracts";

/*
 * Pede ao Hub ligado neste computador que refaça um rodeio com a cópia da nuvem: `pnpm --filter @gestao-campeira/hub-lan recuperar <rodeio>`.
 * A troca precisa estar registrada no painel e o banco daqui, vazio. Ou o rodeio inteiro fica pronto, ou nada é gravado: em caso de falha, dá para repetir.
 */
const resultadoSchema = z.object({ eventos: z.number(), ultima_seq: z.number() }), recusaSchema = z.object({ erro: z.string() });

async function recuperar(): Promise<string> {
  const rodeio = uuidV7Schema.safeParse(process.argv[2]), token = process.env.HUB_SYNC_TOKEN;
  if (!rodeio.success) throw new Error("Informe o identificador do rodeio, como o painel mostra em Computador do parque.");
  if (!token) throw new Error("Falta HUB_SYNC_TOKEN, a mesma credencial com que o Hub foi ligado.");
  const porta = z.coerce.number().int().min(1).max(65_535).parse(process.env.HUB_PORT ?? "3444");
  let resposta: Response;
  try {
    resposta = await fetch(`http://127.0.0.1:${porta}/api/v1/sync/recuperar/${rodeio.data}`, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify({ client_mutation_id: v7() }) });
  } catch { throw new Error(`O Hub não respondeu na porta ${porta}. Ligue o Hub neste computador e rode de novo.`); }
  const corpo: unknown = await resposta.json().catch(() => null);
  if (!resposta.ok) {
    const recusa = recusaSchema.safeParse(corpo);
    throw new Error(recusa.success ? recusa.data.erro : `O Hub respondeu ${resposta.status}. Confira o registro dele e rode de novo.`);
  }
  const { eventos, ultima_seq } = resultadoSchema.parse(corpo);
  return `Rodeio refeito neste computador: ${eventos} registros, até o nº ${ultima_seq}. Confira a última armada de cada cancha antes de seguir.`;
}

try { console.log(await recuperar()); }
catch (erro) { console.error(erro instanceof Error ? erro.message : "Falha na recuperação."); process.exitCode = 1; }
