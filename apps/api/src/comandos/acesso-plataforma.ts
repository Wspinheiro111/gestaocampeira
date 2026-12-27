import { z } from "zod";
import { openDatabase } from "@gestao-campeira/db";
import { liberarAdministrador } from "../plataforma/administrador.js";

/*
 * Primeira conta da administração, ou link novo para quem perdeu a senha:
 *   pnpm --filter @gestao-campeira/api acesso-plataforma "Nome da pessoa" pessoa@exemplo.com
 * Roda no servidor da nuvem, com as mesmas DATABASE_URL, JWT_SECRET e WEB_ORIGIN da API.
 */
const [nome = "", email = ""] = process.argv.slice(2);
const ambiente = z.object({ JWT_SECRET: z.string().min(32), WEB_ORIGIN: z.url().default("http://localhost:3000") }).safeParse(process.env);
if (!nome || !z.email().safeParse(email).success) {
  console.error('Informe o nome e o e-mail: pnpm --filter @gestao-campeira/api acesso-plataforma "Nome da pessoa" pessoa@exemplo.com');
  process.exitCode = 1;
} else if (!ambiente.success) {
  console.error("Defina JWT_SECRET (o mesmo da API, com 32 caracteres ou mais) e WEB_ORIGIN (o endereço das telas).");
  process.exitCode = 1;
} else {
  const { db, client } = await openDatabase();
  try {
    const { endereco, nova } = await liberarAdministrador(db, { nome, email, segredo: ambiente.data.JWT_SECRET, webOrigin: new URL(ambiente.data.WEB_ORIGIN).origin });
    console.log(`${nova ? "Conta da administração criada." : "Link novo para uma conta que já existe."} Abra este endereço para definir a senha. Ele serve uma vez só:\n\n${endereco}\n`);
  } catch (erro) {
    console.error(erro instanceof Error ? erro.message : "Não foi possível gerar o link.");
    process.exitCode = 1;
  } finally { client.close(); }
}
