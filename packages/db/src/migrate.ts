import { fileURLToPath } from "node:url";
import { migrate } from "drizzle-orm/libsql/migrator";
import { openDatabase } from "./client.js";

const { db, client } = await openDatabase();
try {
  await migrate(db, { migrationsFolder: fileURLToPath(new URL("../drizzle/", import.meta.url)) });
  console.log("Migrations GestãoCampeira aplicadas.");
} finally {
  client.close();
}
