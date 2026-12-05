import { defineConfig } from "drizzle-kit";
export default defineConfig({
  schema: "./src/schema.ts",
  out: process.env.DRIZZLE_OUTPUT_DIR ?? "./drizzle",
  dialect: "sqlite",
});
