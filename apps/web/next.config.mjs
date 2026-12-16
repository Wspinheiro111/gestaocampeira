/** @type {import('next').NextConfig} */
const config = {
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
