"use client";

import { Suspense, useEffect, useRef, useState } from "react";
import type { FormEvent } from "react";
import { useParams, useSearchParams } from "next/navigation";
import { io } from "socket.io-client";
import { escreverAncora, estadoJuradoSchema, situacaoArmadasSchema, uuidV7Schema } from "@gestao-campeira/contracts";
import { ancoraDoEndereco, BancoJurado, desfazerArmadaLocal, drenarFilaLocal, ErroFilaLocal, ErroHistoricoDivergente, guardarRetrato, lerAncora, lerRetrato, listarFilaLocal, registrarArmadaLocal } from "../../../../lib/offline-db";
import type { EscopoJurado, EstadoJurado, ItemArquivo, ItemOutbox } from "../../../../lib/offline-db";
import { acompanharCancha } from "../../../../lib/acompanhar-cancha";
import { ehRegistro, ErroHttp, origem, requisitar } from "../../../../lib/api";
import { adotarHistoricoDoHub, concluirDecididas, localizarAusentes, tentarNovamente } from "../../../../lib/conferencia-jurado";
import type { ConsultarArmadas } from "../../../../lib/conferencia-jurado";
import { prepararShellJurado } from "../../../../lib/shell-jurado";
import { criarSinaisJurado } from "../../../../lib/audio-haptics";
import { apagarSessaoJurado, guardarSessaoJurado, lancamentosEstavamAbertos, lerSessaoJurado, marcarLancamentosAbertos } from "../../../../lib/sessao-jurado";
import { DialogoComissao, PainelConferencia } from "./conferencia";

type Decisao = "POSITIVA" | "NEGATIVA" | "REPETICAO" | "FALTA" | "WO";
const AVISOS_HUB = ["cancha:brete_atualizada", "cancha:julgamento_interno", "cancha:julgamento_desfeito", "cancha:julgamento_revisado", "cancha:conflito_julgamento", "cancha:volta_homologada", "ordem:gerada"];
/** Tentativas de reabrir os lançamentos enquanto outra aba, ou a página de antes da recarga, ainda segura a cancha. */
const TENTATIVAS_REABRIR = 5, ESPERA_OUTRA_ABA_MS = 5_000;
class OutraAba extends Error {}
const escopoDe = (estado: EstadoJurado): EscopoJurado => ({ tenant_id: estado.tenant_id, rodeio_id: estado.rodeio_id, cancha_id: estado.cancha_id, usuario_id: estado.usuario_id });
async function comBanco<T>(usar: (banco: BancoJurado) => Promise<T>): Promise<T> {
  const banco = new BancoJurado();
  try { return await usar(banco); } finally { banco.close(); }
}

function ConsultaJurado() {
  const { canchaId } = useParams<{ canchaId: string }>();
  const rodeio = useSearchParams().get("rodeio") ?? "";
  const [pin, setPin] = useState("");
  const [estado, setEstado] = useState<EstadoJurado | null>(null);
  const [erro, setErro] = useState("");
  const [ocupado, setOcupado] = useState(false);
  const [enviando, setEnviando] = useState(false);
  const [filaLocal, setFilaLocal] = useState<ItemOutbox[] | null>(null);
  const [erroFila, setErroFila] = useState("");
  const [situacaoSync, setSituacaoSync] = useState("");
  const [situacaoTela, setSituacaoTela] = useState("");
  const [origemRetrato, setOrigemRetrato] = useState<"HUB" | "LOCAL">("HUB");
  const [expiraEm, setExpiraEm] = useState<number | null>(null);
  const [modoOperacao, setModoOperacao] = useState(false);
  const [ultimaArmada, setUltimaArmada] = useState<{ id: string; ate: number } | null>(null);
  const [avisoArmada, setAvisoArmada] = useState("");
  // O que o Hub diz agora, mesmo quando a fila local impede de trocar o retrato de trabalho.
  const [noHub, setNoHub] = useState<EstadoJurado | null>(null);
  const [contatoHub, setContatoHub] = useState<{ responde: boolean; motivo: string | null } | null>(null);
  const [divergente, setDivergente] = useState(false);
  const [ausentes, setAusentes] = useState<ItemArquivo[] | null>(null);
  /** Sem um retrato que inclua as armadas confirmadas, o próximo laçador é desconhecido e nada é lançado. */
  const [aguardandoRetrato, setAguardandoRetrato] = useState(false);
  const [comissao, setComissao] = useState(false);
  /** Os lançamentos estavam abertos antes da recarga e voltam sozinhos assim que nada impedir. */
  const [retomar, setRetomar] = useState(false);
  const gravando = useRef(false);
  const geracao = useRef(0);
  const leituraFila = useRef(0);
  /** Avança a cada escrita local: uma consulta iniciada antes dela não pode substituir a tela. */
  const marcoLocal = useRef(0);
  const liberarOperador = useRef<(() => void) | null>(null);
  const pedidoOperador = useRef<Promise<boolean> | null>(null);
  /** Os lançamentos usam a trava da cancha até a saída; um envio avulso a usa só enquanto dura. */
  const operando = useRef(false);
  const tentativasReabrir = useRef(0);
  const outraAbaAte = useRef(0);
  const sinais = useRef<ReturnType<typeof criarSinaisJurado> | null>(null);
  const sincronizando = useRef(false);
  const token = useRef<string | null>(null);
  const ativa = useRef(true);
  const acompanhamento = useRef<ReturnType<typeof acompanharCancha> | null>(null);
  const recuperacao = useRef<ReturnType<typeof acompanharCancha> | null>(null);
  const receber = useRef<(retrato: EstadoJurado, marco: number) => Promise<void>>(async () => {});
  const recusar = useRef<(status: number) => void>(() => {});
  function encerrarSessao(mensagem = "") {
    geracao.current++; token.current = null; operando.current = false; soltarOperador(); recuperacao.current?.encerrar(); recuperacao.current = null; apagarSessaoJurado(canchaId, rodeio);
    setExpiraEm(null); setEstado(null); setFilaLocal(null); setModoOperacao(false); setUltimaArmada(null); setNoHub(null); setContatoHub(null); setDivergente(false); setAusentes(null); setAguardandoRetrato(false); setComissao(false); setRetomar(false); setErro(mensagem);
  }
  recusar.current = (status) => encerrarSessao(status === 404 ? "A cancha não foi encontrada ou não está disponível para esta sessão. As armadas permanecem guardadas." : "A sessão foi recusada pelo Hub. Entre novamente; as armadas permanecem guardadas.");
  useEffect(() => {
    ativa.current = true;
    const sessao = lerSessaoJurado(canchaId, rodeio);
    if (sessao) {
      setOcupado(true);
      void comBanco(async (banco) => {
        try {
          // Retrato ilegível depois de uma atualização vale como ausente: o Hub manda outro.
          const guardado = await lerRetrato(banco, sessao.escopo).catch(() => null);
          if (!ativa.current || !lerSessaoJurado(canchaId, rodeio)) return;
          setRetomar(lancamentosEstavamAbertos(sessao.escopo));
          if (!guardado) { recuperarDoHub(sessao); return; }
          // Se ele ainda não inclui as armadas confirmadas, a tela abre esperando o Hub, sem lançar.
          token.current = sessao.token; setEstado(guardado.retrato); setOrigemRetrato("LOCAL"); setExpiraEm(sessao.expiraEm);
          await verificarFila(guardado.retrato);
        } finally { if (ativa.current) setOcupado(false); }
      });
    }
    return () => { ativa.current = false; geracao.current++; token.current = null; operando.current = false; soltarOperador(); recuperacao.current?.encerrar(); recuperacao.current = null; void sinais.current?.encerrar(); sinais.current = null; };
  }, [canchaId, rodeio]);
  useEffect(() => {
    if (!expiraEm) return;
    const temporizador = setTimeout(() => encerrarSessao("A sessão expirou. Conecte ao Hub e entre novamente; a fila permanece guardada."), Math.max(0, expiraEm - Date.now()));
    return () => clearTimeout(temporizador);
  }, [expiraEm, canchaId, rodeio]);
  useEffect(() => {
    if (!ultimaArmada) return;
    const id = ultimaArmada.id;
    const temporizador = setTimeout(() => setUltimaArmada(atual => atual?.id === id ? null : atual), Math.max(0, ultimaArmada.ate - Date.now()));
    return () => clearTimeout(temporizador);
  }, [ultimaArmada]);

  async function ler(tokenAtual: string, sinal?: AbortSignal): Promise<EstadoJurado> {
    const hub = origem(process.env.NEXT_PUBLIC_HUB_API_URL, true), conhecida = await comBanco((banco) => ancoraDoEndereco(banco, rodeio, canchaId));
    const resposta = await requisitar(`/api/v1/canchas/${encodeURIComponent(canchaId)}/estado-jurado${conhecida ? `?ancora=${escreverAncora(conhecida)}` : ""}`, tokenAtual, undefined, hub, sinal);
    const retrato = estadoJuradoSchema.parse(resposta);
    if (retrato.cancha_id !== canchaId || retrato.rodeio_id !== rodeio) throw new Error("O Hub respondeu com dados de outra cancha ou rodeio.");
    return retrato;
  }
  /** A sessão desta aba continua válida, mas falta o retrato: pergunta ao Hub até ele responder, sem pedir o PIN de novo. */
  function recuperarDoHub({ token: credencial, escopo, expiraEm: validade }: NonNullable<ReturnType<typeof lerSessaoJurado>>) {
    const controle = acompanharCancha<EstadoJurado>({
      ler: async (sinal) => {
        const retrato = await ler(credencial, sinal);
        if (recuperacao.current !== controle) return retrato;
        if (retrato.usuario_id !== escopo.usuario_id || retrato.tenant_id !== escopo.tenant_id) throw new Error("O Hub respondeu para outra sessão.");
        controle.encerrar(); recuperacao.current = null;
        token.current = credencial; setErro(""); setEstado(retrato); setOrigemRetrato("HUB"); setExpiraEm(validade);
        await guardarConsultaLocal(retrato, credencial); await verificarFila(retrato);
        return retrato;
      },
      aoMudar: ({ confirmado, mensagem }) => { if (!confirmado && recuperacao.current === controle) setErro(`${mensagem ?? "Sem conexão com o Hub."} A sessão e as armadas continuam guardadas: a tela volta sozinha quando ele responder.`); },
      aoRecusar: (falha) => { if (recuperacao.current === controle) recusar.current(falha.status); },
    });
    recuperacao.current = controle; setExpiraEm(validade);
    void controle.atualizar();
  }
  const consultarArmadas = (credencial: string): ConsultarArmadas => async (ids) => situacaoArmadasSchema.parse(await requisitar(`/api/v1/canchas/${encodeURIComponent(canchaId)}/armadas/situacao?ids=${ids.join(",")}`, credencial, undefined, origem(process.env.NEXT_PUBLIC_HUB_API_URL, true), AbortSignal.timeout(10_000))).armadas;
  async function verificarFila(retrato: EstadoJurado) {
    const leitura = ++leituraFila.current, geracaoAtual = geracao.current, escopo = escopoDe(retrato);
    const vale = () => ativa.current && leitura === leituraFila.current && geracaoAtual === geracao.current;
    try {
      const [itens, ancora, guardado] = await comBanco((banco) => Promise.all([listarFilaLocal(banco, escopo), lerAncora(banco, escopo), lerRetrato(banco, escopo).catch(() => null)]));
      if (!vale()) return;
      setFilaLocal(itens); setErroFila(""); setDivergente(!!ancora?.divergente_em); setAguardandoRetrato(!guardado || guardado.precisa_reconciliar);
      if (!ancora?.divergente_em) setAusentes(null);
      const ultima = itens.at(-1);
      setUltimaArmada(ultima && ultima.usuario_id === escopo.usuario_id && ultima.estado === "PENDENTE" && !ultima.cancelamento && ultima.primeiro_envio_iniciado_em === null && ultima.pode_desfazer_ate && ultima.pode_desfazer_ate > Date.now() ? { id: ultima.client_mutation_id, ate: ultima.pode_desfazer_ate } : null);
    } catch { if (vale()) { setFilaLocal(null); setErroFila("Não foi possível consultar a fila deste aparelho. Preserve os dados e solicite conferência."); } }
  }
  /** Guarda a resposta do Hub quando ela pode substituir o retrato de trabalho; com armadas pendentes, a tela local prevalece. */
  async function adotarRetrato(retrato: EstadoJurado, marco: number): Promise<"GUARDADO" | "PENDENTE" | "DIVERGENTE"> {
    try {
      await comBanco((banco) => guardarRetrato(banco, retrato));
      if (ativa.current && marco === marcoLocal.current) { setEstado(retrato); setOrigemRetrato("HUB"); }
      return "GUARDADO";
    } catch (falha) {
      if (falha instanceof ErroHistoricoDivergente) return "DIVERGENTE";
      if (falha instanceof ErroFilaLocal) return "PENDENTE";
      throw falha;
    }
  }
  receber.current = async (retrato, marco) => {
    const credencial = token.current, geracaoAtual = geracao.current;
    if (!credencial || !ativa.current || estado?.usuario_id !== retrato.usuario_id || estado.tenant_id !== retrato.tenant_id) return;
    setNoHub(retrato);
    const situacao = await adotarRetrato(retrato, marco);
    if (!ativa.current || geracao.current !== geracaoAtual) return;
    if (situacao === "GUARDADO") { if (!filaLocal || filaLocal.length || divergente || aguardandoRetrato) await verificarFila(retrato); return; }
    // A comissão pode ter decidido neste aparelho ou em outro: o Hub é quem informa.
    if (situacao === "PENDENTE" && filaLocal?.some((item) => item.estado !== "PENDENTE")) await comBanco((banco) => concluirDecididas(banco, escopoDe(retrato), consultarArmadas(credencial))).catch((falha: unknown) => { if (!(falha instanceof ErroFilaLocal)) throw falha; });
    if (!ativa.current || geracao.current !== geracaoAtual) return;
    if ((situacao === "DIVERGENTE") !== divergente || filaLocal?.some((item) => item.estado !== "PENDENTE")) await verificarFila(retrato);
  };
  const logado = estado !== null;
  useEffect(() => {
    if (!logado || !token.current) return;
    const credencial = token.current;
    let hub: string;
    try { hub = origem(process.env.NEXT_PUBLIC_HUB_API_URL, true); } catch { return; }
    const controle = acompanharCancha<EstadoJurado>({
      ler: async (sinal) => { const marco = marcoLocal.current, retrato = await ler(credencial, sinal); await receber.current(retrato, marco); return retrato; },
      aoMudar: (situacao) => { if (ativa.current && token.current === credencial) setContatoHub({ responde: situacao.confirmado, motivo: situacao.mensagem }); },
      aoRecusar: (falha) => { if (ativa.current && token.current === credencial) recusar.current(falha.status); },
    });
    acompanhamento.current = controle;
    void controle.atualizar();
    const atualizar = () => { void controle.atualizar(); };
    const socket = io(hub, { auth: { token: credencial }, transports: ["websocket"] });
    socket.on("connect", () => { void socket.timeout(5000).emitWithAck("cancha:entrar", canchaId).then(atualizar, () => {}); });
    socket.on("disconnect", atualizar);
    for (const aviso of AVISOS_HUB) socket.on(aviso, atualizar);
    const aoVoltar = () => { if (document.visibilityState === "visible") atualizar(); };
    document.addEventListener("visibilitychange", aoVoltar); window.addEventListener("online", atualizar);
    return () => { document.removeEventListener("visibilitychange", aoVoltar); window.removeEventListener("online", atualizar); socket.disconnect(); controle.encerrar(); acompanhamento.current = null; };
  }, [logado, canchaId, rodeio]);
  async function guardarConsultaLocal(retrato: EstadoJurado, credencial: string) {
    const escopo = escopoDe(retrato);
    try {
      const situacao = await adotarRetrato(retrato, marcoLocal.current);
      if (situacao === "PENDENTE" && !await comBanco(async (banco) => (await listarFilaLocal(banco, escopo)).every(item => item.usuario_id === escopo.usuario_id) && !!await lerRetrato(banco, escopo))) return;
      if (guardarSessaoJurado(credencial, escopo)) setExpiraEm(lerSessaoJurado(canchaId, rodeio)?.expiraEm ?? null);
      else if (ativa.current) setSituacaoTela("Não foi possível guardar a sessão nesta aba. A consulta continua online.");
    } catch { if (ativa.current) setSituacaoTela("Não foi possível guardar a sessão e o retrato nesta aba. A consulta continua online."); }
  }
  async function prepararTela() {
    if (ocupado) return;
    setOcupado(true); setSituacaoTela("");
    try {
      await prepararShellJurado();
      if (ativa.current) setSituacaoTela("Tela básica guardada. Inicie a sessão no Hub antes da desconexão.");
    } catch (falha) { if (ativa.current) setSituacaoTela(falha instanceof Error ? falha.message : "Não foi possível preparar a tela offline."); }
    finally { if (ativa.current) setOcupado(false); }
  }
  async function entrar(evento: FormEvent<HTMLFormElement>) {
    evento.preventDefault();
    if (ocupado) return;
    const pinInformado = pin; setPin("");
    encerrarSessao(); setSituacaoSync(""); setErroFila(""); setAvisoArmada(""); setOcupado(true);
    try {
      if (!uuidV7Schema.safeParse(canchaId).success || !uuidV7Schema.safeParse(rodeio).success) throw new Error("O endereço da cancha está incompleto. Peça outro link à organização.");
      const hub = origem(process.env.NEXT_PUBLIC_HUB_API_URL, true);
      const login = await requisitar("/api/v1/auth/login-pin", undefined, { rodeio_id: rodeio, pin: pinInformado }, hub);
      if (!ehRegistro(login) || typeof login.token !== "string" || !["JUIZ", "JUIZ_CHEFE"].includes(String(login.papel))) throw new Error("Este PIN não pertence a um jurado autorizado.");
      const retrato = await ler(login.token);
      if (ativa.current) { token.current = login.token; setEstado(retrato); setOrigemRetrato("HUB"); await guardarConsultaLocal(retrato, login.token); await verificarFila(retrato); }
    } catch (falha) {
      if (ativa.current) setErro(falha instanceof Error ? falha.message : "Não foi possível consultar a cancha.");
    } finally { if (ativa.current) { setPin(""); setOcupado(false); } }
  }
  async function atualizar() {
    if (!token.current || !estado || ocupado) return;
    if (modoOperacao && filaLocal?.length) { setErro("Sincronize ou confira a fila antes de trocar o retrato da cancha."); return; }
    setOcupado(true); setErro("");
    const geracaoAtual = geracao.current, credencial = token.current, marco = marcoLocal.current;
    const atual = () => ativa.current && geracao.current === geracaoAtual && token.current === credencial;
    try {
      const retrato = await ler(credencial);
      if (!atual()) return;
      // Fora dos lançamentos, a consulta mostra o Hub mesmo com armadas pendentes; a tela avisa que elas podem não estar incluídas.
      if (!modoOperacao && marco === marcoLocal.current) { setEstado(retrato); setOrigemRetrato("HUB"); }
      await guardarConsultaLocal(retrato, credencial); await verificarFila(retrato);
    } catch (falha) { if (atual()) {
      if (falha instanceof ErroHttp && [401, 403, 404].includes(falha.status)) recusar.current(falha.status);
      else setErro(falha instanceof Error ? falha.message : "Não foi possível atualizar a cancha.");
    } } finally { if (ativa.current) setOcupado(false); }
  }
  function soltarOperador() {
    const liberar = liberarOperador.current; liberarOperador.current = null; liberar?.();
  }
  const soltarSeLivre = () => { if (!operando.current && !sincronizando.current) soltarOperador(); };
  function adquirirOperador(escopo: { tenant_id: string; rodeio_id: string; cancha_id: string }): Promise<boolean> {
    if (liberarOperador.current) return Promise.resolve(true);
    if (!navigator.locks) return Promise.resolve(false);
    // Lançamentos e envio podem pedir juntos: os dois esperam a mesma resposta, senão um acusaria o outro de ser outra aba.
    return pedidoOperador.current ??= pedirOperador(`gestaocampeira:operador:${escopo.tenant_id}:${escopo.rodeio_id}:${escopo.cancha_id}`).finally(() => { pedidoOperador.current = null; });
  }
  function pedirOperador(nome: string): Promise<boolean> {
    return new Promise<boolean>((resolve, reject) => {
      void navigator.locks.request(nome, { ifAvailable: true }, async trava => {
        if (!trava || !ativa.current) { resolve(false); return; }
        await new Promise<void>(liberar => { liberarOperador.current = liberar; resolve(true); });
      }).catch(reject);
    });
  }
  async function sincronizar(sozinho = false) {
    if (!estado || !token.current || ocupado || sincronizando.current) return;
    sincronizando.current = true;
    const credencial = token.current, geracaoAtual = geracao.current, escopo = escopoDe(estado);
    let filaEsvaziada = false, exibido = estado;
    const atual = () => ativa.current && geracao.current === geracaoAtual && token.current === credencial;
    try {
      if (!await adquirirOperador(escopo)) {
        // A outra aba já cuida do envio: esta só volta a olhar a fila.
        if (sozinho) { outraAbaAte.current = Date.now() + ESPERA_OUTRA_ABA_MS; return; }
        throw new Error("Os lançamentos desta cancha já estão abertos em outra aba, que cuida do envio.");
      }
      if (!atual()) return;
      setEnviando(true); setSituacaoSync("");
      const hub = origem(process.env.NEXT_PUBLIC_HUB_API_URL, true);
      const resultado = await comBanco((banco) => drenarFilaLocal(banco, escopo, async (item, contexto) => {
        const caminho = item.cancelamento ? "julgamentos-desfeitos-offline" : "julgamentos";
        const consulta = `?confirmacao=${contexto.confirmacao}${contexto.ancora ? `&ancora=${escreverAncora(contexto.ancora)}` : ""}`;
        const resposta = await fetch(`${hub}/api/v1/canchas/${encodeURIComponent(canchaId)}/${caminho}${consulta}`, {
          method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${credencial}` },
          body: JSON.stringify(item.cancelamento ? { julgamento: item.julgamento, cancelamento: item.cancelamento } : item.julgamento), credentials: "omit", cache: "no-store", redirect: "error", signal: AbortSignal.timeout(15000),
        });
        const corpo: unknown = await resposta.json().catch(() => null);
        return { status: resposta.status, corpo };
      }));
      if (!atual()) return;
      const mensagens = {
        VAZIA: "Fila enviada. Conferindo o estado da cancha no Hub…",
        OCUPADA: "Outra aba está sincronizando esta cancha. Aguarde e confira novamente.",
        AGUARDAR: "Aguardando o prazo de desfazer, conexão ou confirmação do Hub. As armadas permanecem guardadas.",
        AUTENTICACAO: "A sessão foi recusada. Entre novamente com o PIN do responsável pela fila.",
        OUTRO_USUARIO: "A fila pertence a outro usuário. Entre com o PIN do responsável.",
        BLOQUEADA: "O Hub recusou uma armada. A fila foi preservada para conferência.",
        CONFLITO: "O Hub registrou um conflito. A fila foi preservada para revisão.",
        DIVERGENTE: "O Hub mudou de histórico. As armadas permanecem guardadas até a conferência.",
      } as const;
      setSituacaoSync(mensagens[resultado.estado]);
      if (resultado.estado === "AUTENTICACAO") { recusar.current(401); return; }
      if (resultado.estado !== "VAZIA") return;
      filaEsvaziada = true;
      const confirmada = `Sincronização confirmada. ${resultado.enviados} armada(s) enviada(s) e cancha atualizada.`;
      if (resultado.retrato) {
        // A própria confirmação trouxe o retrato: ele já está guardado e vale mesmo que o Hub caia agora. Um lançamento feito neste meio-tempo prevalece.
        const guardado = await comBanco((banco) => lerRetrato(banco, escopo));
        if (atual() && guardado) { exibido = guardado.retrato; setEstado(guardado.retrato); setOrigemRetrato(guardado.retrato.gerado_em === resultado.retrato.gerado_em ? "HUB" : "LOCAL"); setSituacaoSync(confirmada); }
        return;
      }
      const marco = marcoLocal.current, atualizado = await ler(credencial);
      if (!atual()) return;
      if (atualizado.tenant_id !== escopo.tenant_id || atualizado.usuario_id !== escopo.usuario_id) throw new Error("A sessão não corresponde ao responsável pela fila.");
      const situacao = await adotarRetrato(atualizado, marco);
      if (atual() && situacao === "GUARDADO") { exibido = atualizado; setSituacaoSync(confirmada); }
      else if (atual()) setSituacaoSync("Fila confirmada. O retrato da cancha ainda precisa ser conferido no Hub.");
    } catch (falha) {
      if (atual() && falha instanceof ErroHttp && [401, 403, 404].includes(falha.status)) recusar.current(falha.status);
      else if (atual()) setSituacaoSync(filaEsvaziada ? "As confirmações foram preservadas, mas não foi possível atualizar o retrato. Confira a fila e consulte o Hub novamente." : falha instanceof Error ? falha.message : "Não foi possível sincronizar. Preserve a fila para conferência.");
    } finally {
      if (atual()) await verificarFila(exibido);
      sincronizando.current = false;
      soltarSeLivre();
      if (ativa.current) setEnviando(false);
    }
  }
  /** Executa uma etapa da conferência sem deixar lançamento ou outra consulta concorrer com ela. */
  async function conferir(etapa: (banco: BancoJurado, credencial: string, escopo: EscopoJurado) => Promise<void>) {
    if (!estado || !token.current || ocupado || gravando.current) return;
    const credencial = token.current, geracaoAtual = geracao.current;
    gravando.current = true; marcoLocal.current++; setOcupado(true); setErro("");
    try { await comBanco((banco) => etapa(banco, credencial, escopoDe(estado))); }
    catch (falha) { if (ativa.current && geracao.current === geracaoAtual) setErro(falha instanceof Error ? falha.message : "Não foi possível concluir a conferência."); }
    finally { gravando.current = false; if (ativa.current && geracao.current === geracaoAtual) await verificarFila(estado); if (ativa.current) setOcupado(false); void acompanhamento.current?.atualizar(); }
  }
  const conferirHistorico = () => conferir(async (banco, credencial, escopo) => {
    const encontradas = await localizarAusentes(banco, escopo, consultarArmadas(credencial));
    if (ativa.current) setAusentes(encontradas);
  });
  const adotarHistorico = () => conferir(async (banco, credencial, escopo) => {
    // A lista é refeita no momento da decisão: o que vale é o que falta neste Hub agora.
    const retrato = await ler(credencial), faltam = await localizarAusentes(banco, escopo, consultarArmadas(credencial));
    await adotarHistoricoDoHub(banco, escopo, retrato, faltam);
    if (ativa.current) { setAusentes(null); setNoHub(retrato); setEstado(retrato); setOrigemRetrato("HUB"); setUltimaArmada(null); setSituacaoSync(faltam.length ? `${faltam.length} armada(s) voltaram para a fila de envio.` : "Este aparelho passou a seguir o histórico deste Hub."); }
  });
  const repetirRecusada = (id: string) => conferir((banco, _credencial, escopo) => tentarNovamente(banco, escopo, id));
  const concluirComissao = () => { setComissao(false); void conferir(async (banco, credencial, escopo) => { await concluirDecididas(banco, escopo, consultarArmadas(credencial)); if (ativa.current) setSituacaoSync("Decisão da comissão registrada."); }); };
  async function abrirLancamentos(sozinho = false) {
    if (!estado || !token.current || ocupado || gravando.current) return;
    gravando.current = true; operando.current = true; setOcupado(true); setErro("");
    const banco = new BancoJurado();
    const geracaoAtual = geracao.current, credencial = token.current;
    const escopo = escopoDe(estado);
    try {
      if (!window.isSecureContext || !navigator.locks) throw new Error("Os lançamentos exigem HTTPS e um navegador com proteção entre abas.");
      const sessao = lerSessaoJurado(canchaId, rodeio);
      if (!sessao || sessao.token !== token.current || sessao.escopo.usuario_id !== escopo.usuario_id || sessao.escopo.tenant_id !== escopo.tenant_id) throw new Error("A sessão desta aba precisa ser renovada no Hub.");
      if (!await adquirirOperador(escopo)) throw new OutraAba("Os lançamentos desta cancha já estão abertos em outra aba.");
      const guardado = await lerRetrato(banco, escopo), fila = await listarFilaLocal(banco, escopo);
      if (!ativa.current || geracao.current !== geracaoAtual || token.current !== credencial || !liberarOperador.current) throw new Error("A sessão foi encerrada. Entre novamente.");
      if (!guardado || guardado.precisa_reconciliar) throw new Error("Atualize o retrato da cancha no Hub antes de lançar.");
      if (fila.some(item => item.usuario_id !== escopo.usuario_id || item.estado !== "PENDENTE")) throw new Error("A fila local precisa de conferência antes de novos lançamentos.");
      marcarLancamentosAbertos(escopo); setRetomar(false);
      if (sozinho) setAvisoArmada("Lançamentos reabertos depois da recarga. Confira quem está na brete.");
      setEstado(guardado.retrato); setOrigemRetrato("LOCAL"); setModoOperacao(true); await verificarFila(guardado.retrato);
    } catch (falha) {
      if (geracao.current === geracaoAtual) operando.current = false;
      soltarSeLivre();
      if (sozinho && falha instanceof OutraAba && ++tentativasReabrir.current < TENTATIVAS_REABRIR) return;
      if (ativa.current) { setRetomar(false); setErro(falha instanceof Error ? falha.message : "Não foi possível abrir os lançamentos."); }
    }
    finally { banco.close(); gravando.current = false; if (ativa.current) setOcupado(false); }
  }
  async function lancar(resultado: Decisao) {
    if (!estado || !modoOperacao || ocupado || gravando.current) return;
    const sessao = lerSessaoJurado(canchaId, rodeio), geracaoAtual = geracao.current;
    if (!liberarOperador.current || !sessao || sessao.token !== token.current || sessao.escopo.usuario_id !== estado.usuario_id || sessao.escopo.tenant_id !== estado.tenant_id) { setErro("A sessão expirou ou mudou. Entre novamente no Hub; a fila permanece guardada."); return; }
    gravando.current = true; setOcupado(true); setErro(""); setAvisoArmada("");
    sinais.current ??= criarSinaisJurado();
    const preparado = sinais.current.preparar();
    const banco = new BancoJurado();
    try {
      const escopo = escopoDe(estado);
      const salvo = await registrarArmadaLocal(banco, escopo, resultado, { permitirDesfazer: true, ...(equipe?.ponteiro ? { esperado: { inscricao_id: equipe.inscricao_id, competidor_id: equipe.ponteiro.competidor_id, numero_tentativa: equipe.ponteiro.numero_tentativa } } : {}) });
      marcoLocal.current++;
      await Promise.race([preparado, new Promise<boolean>(resolve => setTimeout(() => resolve(false), 300))]);
      const sinal = sinais.current?.emitir(resultado);
      if (ativa.current && geracao.current === geracaoAtual && token.current === sessao.token) {
        setEstado(salvo.retrato); setOrigemRetrato("LOCAL"); setUltimaArmada({ id: salvo.julgamento.client_mutation_id, ate: Date.parse(salvo.julgamento.occurred_at) + 5000 });
        setAvisoArmada(sinal?.somAgendado ? "Armada guardada neste aparelho." : "Armada guardada. Som indisponível neste aparelho.");
        await verificarFila(salvo.retrato);
      }
    } catch (falha) { if (ativa.current) setErro(falha instanceof Error ? falha.message : "Não foi possível guardar a armada."); }
    finally { banco.close(); gravando.current = false; if (ativa.current) setOcupado(false); }
  }
  async function desfazer() {
    if (!estado || !ultimaArmada || ocupado || gravando.current) return;
    const sessao = lerSessaoJurado(canchaId, rodeio), geracaoAtual = geracao.current;
    if (!liberarOperador.current || !sessao || sessao.token !== token.current || sessao.escopo.usuario_id !== estado.usuario_id || sessao.escopo.tenant_id !== estado.tenant_id) { setErro("A sessão expirou ou mudou. Entre novamente no Hub; a fila permanece guardada."); return; }
    gravando.current = true; setOcupado(true); setErro("");
    const banco = new BancoJurado();
    try {
      const escopo = escopoDe(estado);
      const restaurado = await desfazerArmadaLocal(banco, escopo, ultimaArmada.id);
      marcoLocal.current++;
      if (ativa.current && geracao.current === geracaoAtual && token.current === sessao.token) { setEstado(restaurado); setOrigemRetrato("LOCAL"); setUltimaArmada(null); setAvisoArmada("Desfazer guardado neste aparelho, aguardando confirmação do Hub."); await verificarFila(restaurado); }
    } catch (falha) { if (ativa.current) setErro(falha instanceof Error ? falha.message : "Não foi possível desfazer a armada."); }
    finally { banco.close(); gravando.current = false; if (ativa.current) setOcupado(false); }
  }
  // Depois da recarga, os lançamentos voltam sozinhos. Conferência pendente, histórico divergente ou retrato antigo vêm antes.
  useEffect(() => {
    if (!retomar || !estado || modoOperacao || ocupado || !filaLocal || erroFila || divergente || aguardandoRetrato || filaLocal.some(item => item.usuario_id !== estado.usuario_id || item.estado !== "PENDENTE")) return;
    const temporizador = setTimeout(() => { void abrirLancamentos(true); }, tentativasReabrir.current ? 1_000 : 0);
    return () => clearTimeout(temporizador);
  }, [retomar, estado, modoOperacao, ocupado, filaLocal, erroFila, divergente, aguardandoRetrato]);
  // A fila anda com ou sem os lançamentos abertos: quem entra de novo com o PIN não precisa pedir o envio.
  useEffect(() => {
    if (!estado || !filaLocal?.length || ocupado || enviando || divergente || filaLocal.some(item => item.usuario_id !== estado.usuario_id || item.estado !== "PENDENTE")) return;
    const prazo = Math.max(outraAbaAte.current, filaLocal[0]?.tentar_apos ?? 0, ...filaLocal.map(item => item.cancelamento ? 0 : item.pode_desfazer_ate ?? 0));
    const tentar = () => { if (navigator.onLine && Date.now() >= prazo) void sincronizar(true); };
    const temporizador = setTimeout(tentar, Math.min(60_000, Math.max(250, prazo - Date.now())));
    window.addEventListener("online", tentar);
    return () => { clearTimeout(temporizador); window.removeEventListener("online", tentar); };
  }, [estado, filaLocal, ocupado, enviando, divergente]);
  useEffect(() => {
    if (!modoOperacao || comissao) return;
    const tecla = (evento: KeyboardEvent) => {
      if (evento.repeat || evento.ctrlKey || evento.altKey || evento.metaKey || evento.target instanceof HTMLInputElement || evento.target instanceof HTMLTextAreaElement || (evento.target instanceof HTMLElement && evento.target.isContentEditable)) return;
      const opcoes: Record<string, Decisao> = { "1": "POSITIVA", p: "POSITIVA", "2": "NEGATIVA", n: "NEGATIVA", "3": "REPETICAO", r: "REPETICAO" };
      const decisao = opcoes[evento.key.toLowerCase()];
      if (decisao) { evento.preventDefault(); void lancar(decisao); }
    };
    window.addEventListener("keydown", tecla);
    return () => window.removeEventListener("keydown", tecla);
  });
  const equipe = estado?.fila.find((item) => item.status === "NA_BRETE");
  const membro = equipe?.membros.find((item) => item.competidor_id === equipe.ponteiro?.competidor_id);
  const filaPropria = !!estado && !!filaLocal && filaLocal.every((item) => item.usuario_id === estado.usuario_id), filaLivre = filaPropria && !!filaLocal && filaLocal.every((item) => item.estado === "PENDENTE");
  const parada = filaPropria ? filaLocal?.find((item) => item.estado !== "PENDENTE") ?? null : null;
  return <main className="jurado consulta-jurado">
    <h1>Cancha do jurado</h1>
    <p className="jurado-aviso">Terminal em desenvolvimento: não utilize em rodeio oficial antes da validação completa. A autenticação inicial exige conexão com o Hub.</p>
    <button type="button" disabled={ocupado} onClick={() => void prepararTela()}>Guardar tela básica neste aparelho</button>
    {situacaoTela && <p role="status">{situacaoTela}</p>}
    {!estado ? <form onSubmit={entrar}><label>PIN do jurado<input type="password" inputMode="numeric" autoComplete="off" pattern="[0-9]{6}" maxLength={6} value={pin} onChange={e => setPin(e.target.value.replace(/\D/g, ""))} required /></label><button disabled={ocupado}>{ocupado ? "Consultando…" : "Consultar cancha"}</button></form> : <>
      <section aria-live="polite" className="consulta-brete"><h2>{divergente || parada ? "Na brete, só neste aparelho (sem confirmação do Hub)" : "Na brete"}</h2>
        {equipe && membro && equipe.ponteiro ? <><p className="consulta-nome">{membro.nome}</p><p>Equipe {equipe.codigo} · Laçador {equipe.ponteiro.ordem_membro} de {equipe.membros.length} · Armada {equipe.ponteiro.numero_tentativa}</p></> : <p>Não há equipe na brete.</p>}
        {estado.volta && <p>{estado.volta.modalidade_nome} · Volta {estado.volta.numero}</p>}
        <p className={contatoHub?.responde === false ? "jurado-conexao sem-hub" : "jurado-conexao"}>{!contatoHub ? "Consultando o Hub…" : contatoHub.responde ? "Hub respondendo." : `${contatoHub.motivo ?? "Sem conexão com o Hub."} O que está nesta tela pode ter mudado; os lançamentos ficam guardados neste aparelho.`}</p>
      </section>
      {(divergente || parada) && <PainelConferencia parada={parada} divergente={divergente} ausentes={ausentes} retrato={estado} noHub={noHub} ocupado={ocupado || enviando}
        aoConferirHistorico={() => void conferirHistorico()} aoAdotarHistorico={() => void adotarHistorico()} aoTentar={(id) => void repetirRecusada(id)} aoChamarComissao={() => setComissao(true)} />}
      {comissao && parada && <DialogoComissao canchaId={canchaId} rodeio={rodeio} fila={[parada, ...(filaLocal ?? []).filter((item) => item !== parada)]} retrato={estado} aoDecidir={concluirComissao} aoFechar={() => setComissao(false)} />}
      {!modoOperacao ? <button type="button" disabled={ocupado || !!erroFila || divergente} onClick={() => void abrirLancamentos()}>Abrir lançamentos</button> : <section className="consulta-brete" aria-label="Lançamentos">
        <h2>Registrar armada</h2>
        <p>Os lançamentos são guardados no aparelho e enviados ao Hub quando a conexão permitir.</p>
        <div className="jurado-acoes">{([ ["POSITIVA", "POSITIVA (1/P)"], ["NEGATIVA", "NEGATIVA (2/N)"], ["REPETICAO", "REPETIÇÃO (3/R)"], ["FALTA", "FALTA"], ["WO", "W.O."] ] as const).map(([valor, rotulo]) => <button key={valor} type="button" disabled={ocupado || !equipe?.ponteiro || !!erroFila || !filaLivre || divergente || aguardandoRetrato} onClick={() => void lancar(valor)}>{rotulo}</button>)}</div>
        {aguardandoRetrato && !divergente && filaLivre && <p role="status">Aguardando o Hub informar a ordem atual da cancha para liberar o próximo lançamento.</p>}
        {ultimaArmada && <button type="button" disabled={ocupado} onClick={() => void desfazer()}>Desfazer última armada</button>}
        {avisoArmada && !divergente && !parada && <p role="status">{avisoArmada}</p>}
      </section>}
      <section><h2>Ordem da cancha</h2><ol>{estado.fila.map((item) => <li key={item.inscricao_id}><strong>{item.codigo}</strong> — {item.membros.map((pessoa) => pessoa.nome).join(" / ")} ({item.status === "NA_BRETE" ? "na brete" : item.status === "AGUARDANDO" ? "aguardando" : item.status === "CONCLUIDO" ? "concluída" : "pulada"}){item.conflitos_pendentes > 0 && ` · ${item.conflitos_pendentes} conflito(s) para revisão`}</li>)}</ol></section>
      <section className="consulta-brete" aria-live="polite"><h2>Fila deste aparelho</h2>
        {erroFila ? <p role="alert">{erroFila}</p> : filaLocal === null ? <p>Consultando a fila local…</p> : filaLocal.length === 0 ? <p>Não há armadas pendentes nesta cancha.</p> : <>
          <p>{filaLocal.length} armada(s) preservada(s) neste aparelho.</p>
          {!filaPropria ? <p>A fila pertence a outro usuário. Somente o responsável poderá sincronizá-la.</p> : <p>{filaLocal.some(item => item.estado === "CONFLITO") ? "Há conflito registrado que precisa de revisão." : filaLocal.some(item => item.estado === "BLOQUEADO") ? "Há armada recusada pelo Hub que precisa de conferência." : "As armadas aguardam sincronização."}</p>}
          <p>{origemRetrato === "HUB" ? "A ordem acima vem do Hub e pode não incluir estas armadas." : "A ordem acima é o retrato local e pode divergir do Hub."} Não limpe os dados do navegador.</p>
          {filaLivre && !divergente && <button type="button" disabled={ocupado || enviando} onClick={() => void sincronizar()}>{enviando ? "Sincronizando…" : "Sincronizar armadas"}</button>}
        </>}
        {situacaoSync && !divergente && <p role="status">{situacaoSync}</p>}
      </section>
      <p>{divergente ? "Esta ordem é anterior à mudança de histórico do Hub e não vale como atual." : origemRetrato === "LOCAL" ? "Retrato local recuperado nesta aba; pode estar desatualizado." : "Retrato recebido do Hub."} Atualizado em {new Date(estado.gerado_em).toLocaleString("pt-BR")}.</p>
      <button type="button" onClick={() => void atualizar()} disabled={ocupado}>{ocupado ? "Atualizando…" : "Atualizar cancha"}</button>{" "}
      <button type="button" onClick={() => { encerrarSessao(); setErroFila(""); setSituacaoSync(""); setAvisoArmada(""); }} disabled={ocupado}>Sair</button>
    </>}
    {erro && <p className="jurado-erro" role="alert">{erro}</p>}
  </main>;
}
function ConsultaPorEscopo() {
  const { canchaId } = useParams<{ canchaId: string }>();
  const rodeio = useSearchParams().get("rodeio") ?? "";
  return <ConsultaJurado key={`${canchaId}:${rodeio}`} />;
}
export default function OperacaoJurado() { return <Suspense fallback={<main className="jurado">Carregando…</main>}><ConsultaPorEscopo /></Suspense>; }
