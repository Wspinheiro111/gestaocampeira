import { parseArgs } from "node:util";
import { criarEmail } from "../adapters/email.js";
import { lerErp, lerGestaoCtg, lerInstalacao, lerPagamentos, lerProxies } from "../adapters/ambiente.js";
import { ErroNuvem, lerNuvem } from "./ambiente.js";
import type { Nuvem } from "./ambiente.js";
import { listarCofre } from "./cofre.js";
import { conferirNuvem } from "./conferencias.js";
import { atualizarParaEstaVersao, cofresDa, copiar, ensaiar, lerEstadoCopias, restaurar, voltarBanco } from "./copia.js";
import { lerEstadoVigia, vigiar } from "./vigia.js";
import { quando } from "./vigia-regras.js";

/*
 * Cuida da nuvem por dentro do servidor. Quem chama é o programa `nuvem`, de infra/nuvem, que para e religa os serviços em volta de cada comando:
 *   vigiar | copiar | copias | ensaiar | situacao | testar-aviso | migrar | voltar-banco <arquivo> | restaurar <cópia|ultima> [--de EXTERNO] [--configuracao-em arquivo]
 */
const ONDE = { LOCAL: "neste servidor", EXTERNO: "fora do servidor" } as const;
const dizer = (texto: string): void => { console.log(texto); };

async function mostrarSituacao(nuvem: Nuvem): Promise<boolean> {
  const [vigia, copias] = await Promise.all([lerEstadoVigia(nuvem), lerEstadoCopias(nuvem)]), conferencias = await conferirNuvem(nuvem, copias);
  const nomes = { ENDERECO: "Sistema na internet", TELAS: "Telas na internet", CERTIFICADO: "Endereço seguro", DISCO: "Disco", COPIA: "Cópia neste servidor", COPIA_EXTERNA: "Cópia fora do servidor", ENSAIO: "Ensaio de volta" } as const;
  dizer(`Versão ${nuvem.versao}, em ${nuvem.portal}\n`);
  for (const conferencia of conferencias) dizer(`${conferencia.ok ? "Certo    " : "PROBLEMA "} ${nomes[conferencia.item]}${conferencia.ok ? "" : `: ${conferencia.detalhe}`}`);
  dizer("");
  for (const { nome } of cofresDa(nuvem)) dizer(`Última cópia ${ONDE[nome]}: ${copias[nome].ultima_em ? quando(copias[nome].ultima_em) : "nenhuma ainda"}${copias[nome].erro ? `. A tentativa mais recente falhou: ${copias[nome].erro}` : ""}`);
  dizer(`Último ensaio de volta: ${copias.ensaio.em ? quando(copias.ensaio.em) : "nenhum ainda"}`);
  if (!nuvem.externo) dizer("Atenção: não há cópia fora deste servidor. Se ele se perder, as cópias se perdem junto. Configure com: sudo nuvem copia-externa");
  if (!nuvem.email || !nuvem.avisarPara) dizer("Atenção: o aviso por e-mail está desligado. Configure com: sudo nuvem email");
  if (!nuvem.sinal) dizer("Atenção: se este servidor desligar, ninguém é avisado. Configure o sinal de vida com: sudo nuvem ajustar VIGIA_SINAL_URL");
  if (vigia?.email?.erro) dizer(`O último aviso por e-mail não saiu: ${vigia.email.erro}`);
  if (!vigia || Date.now() - Date.parse(vigia.conferido_em) > 300_000) dizer("O vigia está parado. Religue com: sudo nuvem ligar");
  return conferencias.every(({ ok }) => ok);
}

async function executar(): Promise<boolean> {
  const { values: { de, "configuracao-em": configuracaoEm }, positionals: [comando = "", alvo] } = parseArgs({ args: process.argv.slice(2), allowPositionals: true, strict: true, options: { de: { type: "string" }, "configuracao-em": { type: "string" } } });
  const nuvem = lerNuvem(process.env);
  switch (comando) {
    case "vigiar": {
      const parar = new AbortController();
      for (const sinal of ["SIGTERM", "SIGINT"] as const) process.once(sinal, () => { parar.abort(); });
      await vigiar(nuvem, parar.signal);
      return true;
    }
    case "copiar": {
      const feitas = await copiar(nuvem);
      for (const { cofre, erro } of feitas) dizer(erro ?? `Cópia guardada ${ONDE[cofre]}.`);
      return feitas.every(({ erro }) => erro === null);
    }
    case "copias": {
      for (const cofre of cofresDa(nuvem)) {
        const lista = await listarCofre(cofre, nuvem.trabalho);
        dizer(`\nGuardadas ${ONDE[cofre.nome]}: ${lista.length}`);
        for (const { id, em } of lista) dizer(`  ${id.slice(0, 8)}  ${quando(em)}`);
      }
      return true;
    }
    case "ensaiar": {
      const foto = await ensaiar(nuvem);
      dizer(`A cópia de ${quando(foto.criada_em)}, guardada ${ONDE[(nuvem.externo ?? nuvem.local).nome]}, voltou inteira e abriu.`);
      return true;
    }
    case "situacao": return mostrarSituacao(nuvem);
    case "conferir-configuracao":
      lerPagamentos(process.env); lerErp(process.env); lerGestaoCtg(process.env); lerInstalacao(process.env); lerProxies(process.env);
      return true;
    case "testar-aviso": {
      if (!nuvem.email || !nuvem.avisarPara) throw new ErroNuvem("O aviso por e-mail está desligado. Configure com: sudo nuvem email");
      const email = criarEmail(nuvem.email);
      try { await email.enviar({ para: nuvem.avisarPara, assunto: "Gestão Campeira: teste de aviso", texto: `Este é um teste de ${new URL(nuvem.portal).host}. Quando algo cair ou a cópia de segurança parar, o aviso chega neste endereço.\n` }); }
      catch (erro) { throw new ErroNuvem(`O e-mail não saiu: ${erro instanceof Error ? erro.message : String(erro)}`); }
      finally { email.fechar(); }
      dizer(`Teste enviado para ${nuvem.avisarPara}.`);
      return true;
    }
    case "migrar": {
      // Quem chama lê esta linha para saber qual foto pôr de volta se a versão nova não ligar.
      dizer(`antes=${await atualizarParaEstaVersao(nuvem) ?? ""}`);
      return true;
    }
    case "voltar-banco": {
      if (!alvo) throw new ErroNuvem("Diga qual arquivo volta.");
      dizer(`O banco de antes voltou. O que estava no lugar ficou em ${await voltarBanco(nuvem, alvo) ?? "lugar nenhum"}.`);
      return true;
    }
    case "restaurar": {
      if (!alvo) throw new ErroNuvem("Diga qual cópia volta. Veja a lista com: sudo nuvem copias");
      if (de !== undefined && de !== "LOCAL" && de !== "EXTERNO") throw new ErroNuvem("--de aceita LOCAL ou EXTERNO.");
      const { foto, cofre, guardado } = await restaurar(nuvem, { qual: alvo, ...(de ? { de } : {}), ...(configuracaoEm ? { configuracaoEm } : {}) });
      dizer(`Voltou a cópia de ${quando(foto.criada_em)}, guardada ${ONDE[cofre]}.`);
      if (guardado) dizer(`O banco que estava no lugar não foi apagado. Está em ${guardado}.`);
      return true;
    }
    default: throw new ErroNuvem(`Não conheço o comando ${comando || "vazio"}.`);
  }
}

try { if (!await executar()) process.exitCode = 1; }
catch (erro) { console.error(erro instanceof ErroNuvem ? erro.message : erro); process.exitCode = 1; }
