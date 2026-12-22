import { z } from "zod";
import { configMidiaSchema } from "@gestao-campeira/contracts";

const PADRAO: z.infer<typeof configMidiaSchema> = { intervaloRotacaoSegundos: 10, broadcastDelayMs: 1500, mostrarPatrocinadoresOverlay: true };

/** Configuração de mídia do rodeio. Se o registro estiver ilegível, vale o padrão da SPEC: publicar sem o intervalo de conferência seria pior. */
export function configuracaoMidia(json: string): z.infer<typeof configMidiaSchema> {
  try { return configMidiaSchema.parse(JSON.parse(json)); } catch { return PADRAO; }
}
