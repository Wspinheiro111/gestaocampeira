import nodemailer from "nodemailer";
import { z } from "zod";

export const emailConfigSchema = z.strictObject({
  /** `smtps://` cifra desde o início; `smtp://` só vale se o servidor aceitar STARTTLS, menos na própria máquina. */
  smtpUrl: z.string().refine((valor) => {
    const url = URL.canParse(valor) ? new URL(valor) : null;
    return url !== null && ["smtp:", "smtps:"].includes(url.protocol) && url.hostname !== "";
  }, "SMTP_URL deve começar com smtp:// ou smtps://."),
  remetente: z.string().trim().min(3).max(200).refine((valor) => /^(?:[^<>\r\n]+<[^<>\s@]+@[^<>\s@]+>|[^<>\s@]+@[^<>\s@]+)$/.test(valor), "EMAIL_FROM deve ser um e-mail ou `Nome <e-mail>`."),
});
export type Mensagem = { para: string; assunto: string; texto: string };
export type Email = { enviar(mensagem: Mensagem): Promise<void>; fechar(): void };

const ESPERA_MS = 15_000;
export function criarEmail(entrada: z.input<typeof emailConfigSchema>): Email {
  const { smtpUrl, remetente } = emailConfigSchema.parse(entrada), url = new URL(smtpUrl);
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  const transporte = nodemailer.createTransport({
    url: smtpUrl, requireTLS: url.protocol === "smtp:" && !local, connectionTimeout: ESPERA_MS, greetingTimeout: ESPERA_MS, socketTimeout: ESPERA_MS,
    // Nada do que a mensagem traz pode buscar arquivo nem endereço da internet.
    disableFileAccess: true, disableUrlAccess: true,
  });
  return {
    async enviar({ para, assunto, texto }) { await transporte.sendMail({ from: remetente, to: { name: "", address: para }, subject: assunto, text: texto }); },
    fechar: () => transporte.close(),
  };
}
