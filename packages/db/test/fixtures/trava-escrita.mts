import { setTimeout as aguardar } from "node:timers/promises";
import { sql } from "drizzle-orm";
import { openDatabase } from "../../src/client.js";

const url = process.env.GESTAO_CAMPEIRA_TEST_DB;
if (!url || !process.send) throw new Error("Ambiente do teste de concorrência ausente.");
const { db, client } = await openDatabase({ url });
try {
  await db.transaction(async (tx) => {
    await tx.run(sql`UPDATE valor SET numero = numero + 1`);
    process.send?.("bloqueado");
    await aguardar(Number(process.env.GESTAO_CAMPEIRA_TEST_ESPERA ?? 250));
  });
} finally { client.close(); }
