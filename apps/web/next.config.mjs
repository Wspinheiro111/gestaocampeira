/** @type {import('next').NextConfig} */
const config = {
  transpilePackages: ["@gestao-campeira/contracts", "@gestao-campeira/engines"],
  webpack(configuracao) {
    configuracao.resolve.extensionAlias = { ...configuracao.resolve.extensionAlias, ".js": [".ts", ".tsx", ".js"] };
    return configuracao;
  },
};
export default config;
