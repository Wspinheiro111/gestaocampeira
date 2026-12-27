import { parseArgs } from "node:util";
import { ProgramaNaoLigou, atualizar, carregar, conferirAgora, endereco, escolherImpressora, instalar, registros, religarAnterior, vigiar } from "./comandos.js";
import type { Opcoes } from "./comandos.js";
import { ErroParque, comTrava } from "./sistema.js";

const AJUDA = `Computador do parque, Gestão Campeira

  sudo campeira conferir            confere rede, certificado, impressora e programas
  sudo campeira carregar            traz o rodeio que começou, ou refaz o de um computador trocado
  sudo campeira impressora          procura a impressora, imprime um teste e guarda a escolha
  sudo campeira impressora 192.168.0.50
  sudo campeira endereco            mostra o endereço que os aparelhos abrem
  sudo campeira atualizar           instala a versão nova, com o rodeio parado
  sudo campeira registros           mostra os últimos registros dos programas`;

/** Falhas conhecidas saem em uma frase. O que sobra é defeito, e vai inteiro para quem cuida do sistema. */
async function executar(): Promise<boolean> {
  let lidos: { values: Opcoes & { ajuda?: boolean }; positionals: string[] };
  try {
    lidos = parseArgs({ args: process.argv.slice(2), allowPositionals: true, strict: true, options: {
      nuvem: { type: "string" }, placa: { type: "string" }, impressora: { type: "string" }, "impressora-usb": { type: "string" }, "sem-impressora": { type: "boolean" }, "sem-perguntas": { type: "boolean" }, recomecar: { type: "boolean" }, "usar-atual": { type: "boolean" }, ajuda: { type: "boolean", short: "h" },
    } });
  } catch { throw new ErroParque(`Não entendi uma das opções.\n\n${AJUDA}`); }
  const { values: opcoes, positionals: [comando, alvo, ...sobra] } = lidos;
  if (opcoes.ajuda || comando === undefined || comando === "ajuda") { console.log(AJUDA); return true; }
  if (sobra.length) throw new ErroParque(`Sobrou algo no comando: ${sobra.join(" ")}.\n\n${AJUDA}`);
  if (process.getuid?.() !== 0) throw new ErroParque(`Rode com sudo: sudo campeira ${process.argv.slice(2).join(" ")}`);
  const comandos: Readonly<Record<string, () => Promise<boolean>>> = {
    instalar: () => instalar(alvo, opcoes), conferir: conferirAgora, carregar, impressora: () => escolherImpressora(alvo, opcoes), endereco: () => endereco(opcoes), vigiar,
  }, escolhido = comandos[comando];
  if (comando === "atualizar") return atualizar();
  if (comando === "registros") return registros();
  if (!escolhido) throw new ErroParque(`Não conheço o comando ${comando}.\n\n${AJUDA}`);
  try {
    const feito = await comTrava(comando === "vigiar" ? 0 : 180_000, escolhido);
    if (feito) return feito.resultado;
    if (comando === "vigiar") return true;
    throw new ErroParque("Outro comando do computador do parque está rodando. Espere ele terminar e rode de novo.");
  } catch (erro) {
    if (!(erro instanceof ProgramaNaoLigou)) throw erro;
    console.error(`\nA versão nova não ligou neste computador:\n${erro.message}\n\nVoltando à versão anterior, com o banco de antes.`);
    if (!await religarAnterior(erro)) console.error("A versão anterior também não ligou. Não apague nada e chame quem cuida do sistema.");
    return false;
  }
}

try { if (!await executar()) process.exitCode = 1; }
catch (erro) { console.error(erro instanceof ErroParque ? `\n${erro.message}` : erro); process.exitCode = 1; }
