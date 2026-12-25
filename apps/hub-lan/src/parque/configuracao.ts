import { z } from "zod";
import { computadorConfiguradoSchema, uuidV7Schema } from "@gestao-campeira/contracts";
import { ATUAL, CONFIG, DADOS, ErroParque, PORTA_HUB, PORTA_TELAS, ROOT, USUARIO, gravar, lerSeExiste } from "./sistema.js";

export const impressoraSchema = z.discriminatedUnion("modo", [
  z.strictObject({ modo: z.literal("PREVIEW_ONLY") }),
  z.strictObject({ modo: z.literal("TCP"), host: z.ipv4(), porta: z.number().int().min(1).max(65_535) }),
  z.strictObject({ modo: z.literal("SPOOLER"), fila: z.string().regex(/^[0-9A-Za-z][0-9A-Za-z._-]{0,126}$/) }),
]);
export type Impressora = z.infer<typeof impressoraSchema>;
const papelSchema = z.strictObject({ larguraMm: z.union([z.literal(58), z.literal(80)]), codificacao: z.enum(["cp850", "cp860"]) });
export type Papel = z.infer<typeof papelSchema>;
export const PAPEL_COMUM: Papel = { larguraMm: 80, codificacao: "cp860" };

/** Tudo o que este computador é. A chave da autoridade fica em arquivo próprio, porque só ela abre os aparelhos do CTG. */
export const configuracaoSchema = z.strictObject({
  nuvem: z.url(), computador: computadorConfiguradoSchema.omit({ autoridade_pem: true }), maquina: z.string(), /** Impressão do código usado, para o mesmo comando poder ser repetido. */ codigo: z.string(),
  impressora: impressoraSchema, papel: papelSchema,
});
export type Configuracao = z.infer<typeof configuracaoSchema>;
/** Guardado antes de falar com a nuvem: se a resposta se perder, o mesmo pedido devolve a mesma identidade em vez de queimar o código. */
export const pedidoSchema = z.strictObject({ client_mutation_id: uuidV7Schema, nuvem: z.string(), codigo: z.string(), maquina: z.string(), versao: z.string() });
export type Pedido = z.infer<typeof pedidoSchema>;

export const ARQUIVOS = {
  configuracao: `${CONFIG}/configuracao.json`, pedido: `${CONFIG}/pedido.json`, autoridade: `${CONFIG}/autoridade.key`, raiz: `${CONFIG}/autoridade.crt`, ambienteHub: `${CONFIG}/hub.env`, entrada: `${CONFIG}/Caddyfile`,
  chaveFolha: `${CONFIG}/tls/computador.key`, folha: `${CONFIG}/tls/computador.crt`, pagina: `${DADOS}/pagina/index.html`, certificadoParaBaixar: `${DADOS}/pagina/gestao-campeira.crt`,
  bancoPasta: `${DADOS}/banco`, banco: `${DADOS}/banco/hub.db`, copias: `${DADOS}/copias`,
} as const;
export async function lerArquivo<T>(caminho: string, esquema: z.ZodType<T>): Promise<T | null> {
  const lido = await lerSeExiste(caminho);
  if (lido === null) return null;
  try { return esquema.parse(JSON.parse(lido)); }
  catch { throw new ErroParque(`O arquivo ${caminho} está estragado. Não apague nada: chame quem cuida do sistema.`); }
}
export const lerConfiguracao = () => lerArquivo(ARQUIVOS.configuracao, configuracaoSchema);
export const gravarSegredo = (caminho: string, valor: object) => gravar(caminho, `${JSON.stringify(valor, null, 2)}\n`, 0o600, ROOT);

/** Formato que o systemd lê. Um valor com aspas, barra ou cifrão mudaria de sentido, e é melhor parar do que ligar o Hub com a senha errada. */
export function comoAmbiente(variaveis: Readonly<Record<string, string>>): string {
  return Object.entries(variaveis).map(([nome, valor]) => {
    if (!/^[\x20-\x7e]*$/.test(valor) || /["'\\$`]/.test(valor)) throw new Error(`A configuração ${nome} tem um caractere que não pode ser gravado.`);
    return `${nome}="${valor}"\n`;
  }).join("");
}
/** O mesmo que o Hub leria se fosse configurado à mão. `endereco` é o oficial, e não muda quando o roteador muda de ideia. */
export function ambienteDoHub({ nuvem, computador, impressora, papel }: Configuracao, endereco: string): string {
  const banco = `file:${ARQUIVOS.banco}`;
  return comoAmbiente({
    NODE_ENV: "production", HUB_PORT: String(PORTA_HUB), HUB_DATABASE_URL: banco, DATABASE_URL: banco, JWT_SECRET: computador.jwt_secret, WEB_ORIGIN: endereco, PUBLIC_PORTAL_URL: computador.portal_url,
    CLOUD_API_URL: nuvem, HUB_SYNC_TOKEN: computador.token, HUB_DEVICE_ID: computador.device_id, PRINTER_MODE: impressora.modo,
    ...(impressora.modo === "TCP" ? { PRINTER_TCP_HOST: impressora.host, PRINTER_TCP_PORT: String(impressora.porta) } : {}), ...(impressora.modo === "SPOOLER" ? { PRINTER_SPOOLER_QUEUE: impressora.fila } : {}),
    PRINTER_WIDTH_MM: String(papel.larguraMm), PRINTER_CODEPAGE: papel.codificacao,
  });
}

/**
 * Porta de entrada da rede do parque. Atende em qualquer número que a máquina tiver, com um certificado só. A porta 80 não leva ao sistema:
 * serve para um aparelho novo pegar o certificado sem internet, e a página ensina o resto.
 */
export const ENTRADA = `{
	admin off
	auto_https off
	persist_config off
	default_sni campeira.local
	fallback_sni campeira.local
	servers {
		protocols h1 h2
	}
	log {
		output stderr
		level WARN
	}
}
https:// {
	tls ${ARQUIVOS.folha} ${ARQUIVOS.chaveFolha}
	@hub path /api/* /socket.io/*
	reverse_proxy @hub 127.0.0.1:${PORTA_HUB}
	reverse_proxy 127.0.0.1:${PORTA_TELAS}
}
http:// {
	root * ${DADOS}/pagina
	header Cache-Control no-store
	@certificado path /gestao-campeira.crt
	header @certificado Content-Type application/x-x509-ca-cert
	header @certificado Content-Disposition "attachment; filename=gestao-campeira.crt"
	@resto not path / /gestao-campeira.crt
	redir @resto / 302
	file_server
}
`;

const servico = (descricao: string, corpo: string, unidade = "") => `[Unit]
Description=${descricao}
${unidade}[Service]
${corpo}
`;
const PRESO = `User=${USUARIO}
Group=${USUARIO}
Restart=always
RestartSec=2
NoNewPrivileges=yes
ProtectSystem=strict
ProtectHome=yes
PrivateTmp=yes`;
const LIGA_COM_A_MAQUINA = "\n[Install]\nWantedBy=multi-user.target";
const NO_HUB = `WorkingDirectory=${ATUAL}/app/apps/hub-lan`, NODE = `${ATUAL}/node/bin/node`;
/** Os programas do parque. Ligam com a máquina, voltam sozinhos se caírem e não precisam de internet nem de rede para subir. */
export const UNIDADES: Readonly<Record<string, string>> = {
  "campeira-hub.service": servico("Gestao Campeira: programa do rodeio", `${PRESO}
ReadWritePaths=${ARQUIVOS.bancoPasta}
${NO_HUB}
EnvironmentFile=${ARQUIVOS.ambienteHub}
ExecStartPre=${NODE} --import tsx ../../packages/db/src/migrate.ts
ExecStart=${NODE} --import tsx src/index.ts
TimeoutStartSec=120${LIGA_COM_A_MAQUINA}`, "StartLimitIntervalSec=0\n"),
  "campeira-telas.service": servico("Gestao Campeira: telas", `${PRESO}
WorkingDirectory=${ATUAL}/telas/apps/web
Environment=NODE_ENV=production HOSTNAME=127.0.0.1 PORT=${PORTA_TELAS}
ExecStart=${NODE} server.js${LIGA_COM_A_MAQUINA}`, "StartLimitIntervalSec=0\n"),
  "campeira-entrada.service": servico("Gestao Campeira: porta de entrada da rede", `${PRESO}
AmbientCapabilities=CAP_NET_BIND_SERVICE
Environment=XDG_DATA_HOME=/tmp XDG_CONFIG_HOME=/tmp
ExecStart=${ATUAL}/caddy/caddy run --config ${ARQUIVOS.entrada} --adapter caddyfile${LIGA_COM_A_MAQUINA}`, "StartLimitIntervalSec=0\n"),
  "campeira-vigia.service": servico("Gestao Campeira: confere rede, certificado e programas", `Type=oneshot
ExecStart=${ATUAL}/campeira vigiar
TimeoutStartSec=120`),
  "campeira-vigia.timer": `[Unit]
Description=Gestao Campeira: confere o computador do parque a cada minuto
[Timer]
OnActiveSec=5s
OnUnitInactiveSec=60s
AccuracySec=5s

[Install]
WantedBy=timers.target
`,
};
export const SERVICOS = ["campeira-hub.service", "campeira-telas.service", "campeira-entrada.service"] as const;
export const VIGIA = "campeira-vigia.timer";

const html = (texto: string) => texto.replace(/[&<>"]/g, (letra) => `&#${letra.charCodeAt(0)};`);
/** O que aparece em `http://` para quem ainda não tem o certificado. */
export const paginaDoParque = ({ endereco, entidade, numero }: { endereco: string; entidade: string; numero: string }): string => `<!doctype html>
<html lang="pt-BR"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Gestão Campeira: rede do parque</title>
<style>body{font:18px/1.5 system-ui,sans-serif;max-width:36rem;margin:0 auto;padding:24px;color:#1d1a16;background:#fbf7f0}a.botao{display:inline-block;padding:14px 20px;margin:4px 0;border-radius:8px;background:#7a2e1d;color:#fff;text-decoration:none;font-weight:700}li{margin:0 0 16px}code{background:#eee4d3;padding:2px 6px;border-radius:4px}</style>
<h1>${html(entidade)}</h1>
<p>Prepare este aparelho uma vez só. Depois disso ele abre o rodeio sem avisos, inclusive sem internet.</p>
<ol><li>Baixe o certificado do parque:<br><a class="botao" href="/gestao-campeira.crt">Baixar certificado</a><br>Ele aparece como <b>Gestao Campeira - Parque ${html(numero)}</b>.</li>
<li>Instale. <b>Android:</b> Configurações, Segurança, Instalar certificado, Certificado CA, e escolha o arquivo baixado. <b>iPhone e iPad:</b> Ajustes, Perfil Baixado, Instalar; depois Geral, Sobre, Ajustes de Confiança de Certificado, e ligue a confiança.</li>
<li>Abra o rodeio:<br><a class="botao" href="${html(endereco)}">${html(endereco)}</a></li></ol>
</html>
`;
