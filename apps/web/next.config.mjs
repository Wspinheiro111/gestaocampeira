import { fileURLToPath } from "node:url";

/** O pacote do parque e o da nuvem levam as telas com tudo de que elas precisam, sem instalar nada onde vão rodar. */
const emPacote = process.env.TELAS_EM_PACOTE === "1" ? { output: "standalone", outputFileTracingRoot: fileURLToPath(new URL("../../", import.meta.url)) } : {};
/** @type {import('next').NextConfig} */
const config = {
  ...emPacote,
  async headers() {
    return [{ source: "/jurado/:canchaId/operacao", headers: [{ key: "x-gestaocampeira-shell", value: "jurado-v1" }] }];
  },
  transpilePackages: ["@gestao-campeira/contracts", "@gestao-campeira/engines"],
  webpack(configuracao) {
    configuracao.resolve.extensionAlias = { ...configuracao.resolve.extensionAlias, ".js": [".ts", ".tsx", ".js"] };
    return configuracao;
  },
};
export default config;
