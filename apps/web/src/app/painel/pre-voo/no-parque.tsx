"use client";

import { useMemo } from "react";
import { computadoresSchema, computadorParqueSchema } from "@gestao-campeira/contracts";
import { requisitar } from "../../../lib/api";
import { enderecoDoParque } from "../../../lib/parque";
import { Qr } from "../../qr";
import { usarConsulta } from "../../usar-consulta";

/** A cópia da internet não alcança a rede do parque: os testes que falam com o Hub, a impressora e os tablets abrem pelo endereço de lá. */
export function NoParque({ rodeio, token }: { rodeio: string; token: string }) {
  const caminho = `/api/v1/rodeios/${encodeURIComponent(rodeio)}/hub`;
  const ler = useMemo(() => async (sinal: AbortSignal) => {
    const [computadores, hub] = await Promise.all([requisitar("/api/v1/entidade/computadores", token, undefined, undefined, sinal), requisitar(caminho, token, undefined, undefined, sinal)]);
    return enderecoDoParque(computadoresSchema.parse(computadores), computadorParqueSchema.parse(hub).atual);
  }, [caminho, token]);
  const { dados, falha } = usarConsulta(caminho, ler, { intervaloMs: 15_000, servico: "NUVEM" });
  return <section className="impressora" aria-label="Testes no parque"><h2>Testes no parque</h2><p>Banco, impressora, tablet e contingência são testados no próprio parque, na rede do computador que vai comandar o rodeio. Aqui você acompanha o resultado e libera a operação.</p>
    {dados?.tipo === "INSTALADO" ? dados.lugares.map(({ device_id, nome, endereco }) => { const url = `${endereco}/painel/pre-voo?rodeio=${encodeURIComponent(rodeio)}`; return <div key={device_id}><h3>{nome}</h3><p>Com o aparelho na rede do parque: <a href={url}>{url}</a></p><figure className="qr-tablet"><Qr conteudo={url} rotulo={`QR Code do pré-voo em ${nome}`} /><figcaption>Ou aponte a câmera para este código.</figcaption></figure></div>; })
      : dados ? <p>{dados.tipo === "FALTA" ? dados.motivo : "O computador do parque foi instalado à mão. Peça o endereço a quem instalou e abra o pré-voo por ele."}</p> : <p role="status">{falha ?? "Procurando o computador do parque…"}</p>}
    <p>Os aparelhos precisam confiar no computador uma vez. <a href="/painel/computadores">Ver os computadores e pegar o certificado</a></p></section>;
}
