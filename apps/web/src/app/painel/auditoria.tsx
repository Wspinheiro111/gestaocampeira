"use client";

import { useMemo, useState } from "react";
import { auditoriaRodeioSchema } from "@gestao-campeira/contracts";
import type { GrupoAuditoria, RegistroAuditoria } from "@gestao-campeira/contracts";
import { NOME_PAPEL, nomeCampo, quando, valorCampo } from "../../lib/painel";
import { usarTerminal } from "../terminal";
import { usarConsulta } from "../usar-consulta";

const GRUPOS: readonly (readonly [GrupoAuditoria | "", string])[] = [["", "Tudo"], ["PROVA", "Provas"], ["DINHEIRO", "Dinheiro"], ["CADASTRO", "Cadastro"], ["OPERACAO", "Operação"]];
const RECENTES = "recentes";

function Registro({ registro }: { registro: RegistroAuditoria }) {
  const { mudancas, mudancas_omitidas: omitidas } = registro;
  return <li className="registro"><div className="registro-topo"><time dateTime={registro.em}>{quando(registro.em)}</time><h3>{registro.titulo}</h3>{registro.com_pin && <span className="etiqueta etiqueta-ok">Assinado com PIN</span>}</div>
    <p>{registro.alvo && <><strong>{registro.alvo}</strong>. </>}{registro.responsavel}{registro.papel && ` (${NOME_PAPEL[registro.papel]})`}{registro.motivo && <>: “{registro.motivo}”</>}</p>
    {mudancas.length > 0 && <details><summary>O que mudou</summary><ul>{mudancas.map(({ campo, de, para }) => <li key={campo}>{nomeCampo(campo)}: {de !== null && <><s>{valorCampo(campo, de)}</s> → </>}{valorCampo(campo, para)}</li>)}{omitidas > 0 && <li>e mais {omitidas} {omitidas === 1 ? "campo" : "campos"}</li>}</ul>{registro.aparelho && <p className="dica">Aparelho {registro.aparelho}</p>}</details>}</li>;
}

/** Quem fez o quê, quando e por quê. Só leitura: nada daqui pode ser apagado ou alterado. */
export function Auditoria() {
  const { rodeio, sessao: { servico }, consultar } = usarTerminal();
  const [grupo, setGrupo] = useState<GrupoAuditoria | "">("");
  // Cada item é o ponto onde começa uma página mais antiga; vazio, a tela mostra o que acabou de acontecer.
  const [paginas, setPaginas] = useState<readonly string[]>([]);
  const antes = paginas.at(-1);
  const ler = useMemo(() => (sinal: AbortSignal) => {
    const filtro = new URLSearchParams({ ...(grupo ? { grupo } : {}), ...(antes ? { antes } : {}) });
    return consultar(`/api/v1/rodeios/${rodeio}/auditoria${filtro.size ? `?${filtro}` : ""}`, auditoriaRodeioSchema, sinal);
  }, [consultar, rodeio, grupo, antes]);
  const { dados, falha } = usarConsulta(`auditoria:${grupo}:${antes ?? RECENTES}`, ler, { intervaloMs: antes ? 3_600_000 : 10_000, servico });
  const proximo = dados?.proximo;
  return <section aria-label="Auditoria"><h2>Auditoria</h2><p className="dica">{servico === "HUB" ? "Registros deste Hub. O que foi feito na nuvem depois do início do rodeio aparece só lá." : "Registros da nuvem, com o que o Hub já enviou."}</p>
    <div className="filtros" role="group" aria-label="Mostrar">{GRUPOS.map(([id, nome]) => <button key={nome} type="button" aria-pressed={grupo === id} onClick={() => { setGrupo(id); setPaginas([]); }}>{nome}</button>)}</div>
    {falha && <p className="alerta" role="alert">{falha}</p>}
    {!dados ? !falha && <p role="status">Carregando…</p> : dados.registros.length === 0 ? <p>Nenhum registro.</p> : <ul>{dados.registros.map((registro) => <Registro key={registro.id} registro={registro} />)}</ul>}
    <div className="botoes">{paginas.length > 0 && <button type="button" onClick={() => setPaginas(paginas.slice(0, -1))}>Mais recentes</button>}{proximo && <button type="button" onClick={() => setPaginas([...paginas, proximo])}>Mais antigos</button>}</div>
  </section>;
}
