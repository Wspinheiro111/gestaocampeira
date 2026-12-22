"use client";

import { useId, useState } from "react";
import { z } from "zod";
import { configuracaoRodeioSchema, LIMITE_BANNER, LIMITE_LOGO, patrocinadorRodeioSchema } from "@gestao-campeira/contracts";
import type { PatrocinadorRodeio } from "@gestao-campeira/contracts";
import { reais } from "../../../lib/balcao-secretaria";
import { COTAS, formularioDoPatrocinador, lerPatrocinador, ondeAparece } from "../../../lib/cadastro";
import { reduzirImagem, TIPOS_IMAGEM } from "../../../lib/imagem";
import type { Medida } from "../../../lib/imagem";
import { enderecoImagem } from "../../../lib/telas-midia";
import { usarTerminal } from "../../terminal";
import { Voltar } from "../voltar";
import { EstadoLeitura, usarCadastro, usarLeitura } from "./contexto";
import { ErroDe, Escolha, Formulario, Marcar, Secao, Texto, usarFormulario } from "./formulario";

const patrocinadorSalvoSchema = z.object({ patrocinador: patrocinadorRodeioSchema });
const NOVO = "novo", nomeCota = (cota: PatrocinadorRodeio["cota"]) => COTAS.find(([valor]) => valor === cota)?.[1] ?? cota;

function Imagem({ rotulo, caminho, dica, valor, gravada, caixa, limite, aoMudar }: { rotulo: string; caminho: "logo" | "banner"; dica: string; valor: string | null | undefined; gravada: string | null; caixa: Medida; limite: number; aoMudar: (imagem: string | null | undefined) => void }) {
  const { sessao, ocupado } = usarTerminal(), id = useId(), [preparando, setPreparando] = useState(false), [falha, setFalha] = useState("");
  const mostrada = enderecoImagem(sessao.base, valor === undefined ? gravada : valor);
  async function escolher(arquivo: File | undefined) {
    if (!arquivo) return;
    setFalha(""); setPreparando(true);
    try { aoMudar(await reduzirImagem(arquivo, caixa, limite)); }
    catch (erro) { setFalha(erro instanceof Error ? erro.message : "Não foi possível preparar a imagem."); }
    finally { setPreparando(false); }
  }
  return <div className="campo campo-imagem"><label htmlFor={id}>{rotulo}</label>
    <div className={`imagem-previa imagem-${caminho}`}>{mostrada ? <img src={mostrada} alt={`${rotulo} que vai aparecer`} /> : <p className="dica">Sem imagem</p>}</div>
    <input id={id} type="file" accept={TIPOS_IMAGEM} disabled={ocupado || preparando} aria-describedby={`${id}-dica`} onChange={(evento) => { const { files } = evento.target; void escolher(files?.[0]); evento.target.value = ""; }} />
    <p id={`${id}-dica`} className="dica">{dica}</p>{preparando && <p role="status">Preparando a imagem…</p>}{falha && <p className="erro-campo" role="alert">{falha}</p>}<ErroDe caminho={caminho} />
    {mostrada && <button type="button" className="link" onClick={() => { setFalha(""); aoMudar(gravada === null ? undefined : null); }}>Retirar {rotulo.toLowerCase()}</button>}{valor !== undefined && gravada !== null && <button type="button" className="link" onClick={() => { setFalha(""); aoMudar(undefined); }}>Voltar à imagem gravada</button>}</div>;
}

function Edicao({ gravado, aoMudar }: { gravado: PatrocinadorRodeio | null; aoMudar: () => void }) {
  const { rodeio } = usarTerminal(), { aberto, irPara, concluir, avisar } = usarCadastro(), voltar = () => irPara({ area: "patrocinadores" });
  const { estado, valores: v, mudar, salvar } = usarFormulario({ gravado, montar: formularioDoPatrocinador, ler: lerPatrocinador, maisNovo: (novo, base) => novo?.versao !== base?.versao });
  return <section aria-label={gravado?.nome_empresa ?? "Novo patrocinador"}><Voltar titulo={gravado?.nome_empresa ?? "Novo patrocinador"} texto="Voltar aos patrocinadores" aoVoltar={voltar} />
    <Formulario rotulo={gravado ? `Alterar ${gravado.nome_empresa}` : "Patrocinador novo"} estado={estado} editavel={aberto} botao={gravado ? "Salvar o patrocinador" : "Incluir o patrocinador"} aoVoltar={voltar} impedido={gravado !== null && !estado.alterado}
      aoSalvar={() => salvar((dados, base) => ({ caminho: `/api/v1/rodeios/${rodeio}/patrocinadores${base ? `/${base.id}/editar` : ""}`, descricao: base ? "mudança do patrocinador" : "inclusão do patrocinador", corpo: { ...dados, ...(base ? { versao_esperada: base.versao } : {}) }, resposta: patrocinadorSalvoSchema }),
        ({ patrocinador }) => { aoMudar(); concluir({ area: "patrocinadores" }); avisar(`${patrocinador.nome_empresa} ${gravado ? "salvo" : "incluído"}.`); })}>
      <Secao titulo="A empresa">
        <Texto rotulo="Nome da empresa" caminho="patrocinador.nome_empresa" valor={v.nome} maxLength={80} largo dica="Aparece escrito quando não há imagem." aoMudar={(nome) => mudar({ nome })} />
        <Escolha rotulo="Cota" caminho="patrocinador.cota" valor={v.cota} opcoes={COTAS} aoMudar={(cota) => mudar({ cota })} />
        <Texto rotulo="Valor da cota, em reais" caminho="patrocinador.valor_cota_centavos" valor={v.valor} numerico="decimal" maxLength={14} curto dica="Só a organização vê. Não entra sozinho no fechamento." aoMudar={(valor) => mudar({ valor })} />
      </Secao>
      <Secao titulo="Onde aparece">
        <Marcar rotulo="Telão da cancha" marcado={v.telao} aoMudar={(telao) => mudar({ telao })} /><Marcar rotulo="Transmissão ao vivo" marcado={v.transmissao} aoMudar={(transmissao) => mudar({ transmissao })} /><Marcar rotulo="Página do rodeio no celular" marcado={v.celular} aoMudar={(celular) => mudar({ celular })} />
        <Texto rotulo="Peso no rodízio, de 1 a 10" caminho="patrocinador.peso_rotacao" valor={v.peso} numerico="numeric" maxLength={2} curto dica="Peso 3 aparece três vezes a cada volta do rodízio; peso 1, uma vez." aoMudar={(peso) => mudar({ peso })} />
        <Marcar rotulo="Patrocinador ativo" marcado={v.ativo} aoMudar={(ativo) => mudar({ ativo })} dica="Desmarcado, sai de todas as telas e o cadastro continua guardado." />
      </Secao>
      <Secao titulo="Imagens" texto="A imagem é reduzida aqui no seu aparelho antes de ser enviada. Ela vai junto com o cadastro para o Hub e funciona no parque sem internet.">
        <Imagem rotulo="Logo" caminho="logo" dica="PNG com fundo transparente fica melhor. Aparece nas três telas." valor={v.logo} gravada={gravado?.logo ?? null} caixa={{ largura: 480, altura: 480 }} limite={LIMITE_LOGO} aoMudar={(logo) => mudar({ logo })} />
        <Imagem rotulo="Banner do telão" caminho="banner" dica="Deitado, como 1280 por 640. Sem ele, o telão usa o logo." valor={v.banner} gravada={gravado?.banner ?? null} caixa={{ largura: 1280, altura: 640 }} limite={LIMITE_BANNER} aoMudar={(banner) => mudar({ banner })} />
      </Secao></Formulario></section>;
}

export function Patrocinadores({ item }: { item: string }) {
  const { sessao } = usarTerminal(), { aberto, irPara } = usarCadastro(), consulta = usarLeitura("configuracao", configuracaoRodeioSchema), lista = consulta.dados?.patrocinadores ?? [];
  const aberta = lista.find(({ id }) => id === item);
  return <EstadoLeitura consultas={[consulta]}>{item === NOVO && aberto ? <Edicao key={NOVO} gravado={null} aoMudar={consulta.atualizar} /> : aberta ? <Edicao key={aberta.id} gravado={aberta} aoMudar={consulta.atualizar} />
    : <section aria-label="Patrocinadores"><div className="titulo-acao"><h2>Patrocinadores</h2>{aberto && <button type="button" className="principal" onClick={() => irPara({ area: "patrocinadores", item: NOVO })}>Incluir patrocinador</button>}</div>
      <p>Aparecem em rodízio no telão, na transmissão e na página do rodeio.</p>
      <ul>{lista.map((patrocinador) => { const imagem = enderecoImagem(sessao.base, patrocinador.logo), onde = ondeAparece(patrocinador);
        return <li key={patrocinador.id} className="ficha">{imagem && <img className="marca-ficha" src={imagem} alt="" />}<div className="ficha-texto"><h3>{patrocinador.nome_empresa}{patrocinador.ativo === 0 && <> <span className="etiqueta">Desativado</span></>}</h3><p>Cota {nomeCota(patrocinador.cota).toLowerCase()} de {reais(patrocinador.valor_cota_centavos)}, peso {patrocinador.peso_rotacao}. {onde ? `Aparece em: ${onde}.` : "Não aparece em nenhuma tela."}</p></div>
          <button type="button" aria-label={`${aberto ? "Alterar" : "Ver"} ${patrocinador.nome_empresa}`} onClick={() => irPara({ area: "patrocinadores", item: patrocinador.id })}>{aberto ? "Alterar" : "Ver"}</button></li>; })}</ul>
      {lista.length === 0 && <p>Nenhum patrocinador cadastrado. As telas funcionam sem eles.</p>}</section>}</EstadoLeitura>;
}
