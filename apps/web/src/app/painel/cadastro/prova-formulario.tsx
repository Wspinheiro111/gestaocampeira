"use client";

import { useRef, useState } from "react";
import { z } from "zod";
import { canchaRodeioSchema, MAXIMO_LOTES, modalidadeCadastroSchema, modalidadeRodeioSchema } from "@gestao-campeira/contracts";
import type { ModalidadeRodeio } from "@gestao-campeira/contracts";
import { armadasDosIntegrantes, avisoDasForcas, categoriaNova, diaPorExtenso, formularioDaProva, lerProva, mudarModo, mudarPremio, nomeColocacao, nomeDoTamanho, precosZerados, provaExigeMotivo, proximaColocacao, temInscritos, totalDigitado } from "../../../lib/cadastro";
import type { FormularioProva, LinhaCategoria } from "../../../lib/cadastro";
import { lerDataDigitada, mostrarData } from "../../../lib/balcao-secretaria";
import { usarTerminal } from "../../terminal";
import { usarCadastro } from "./contexto";
import { ErroDe, Escolha, Formulario, Marcar, Opcoes, Secao, Texto, usarFormulario } from "./formulario";

export const modelosSchema = z.object({
  fonte: z.object({ titulo: z.string(), atualizado_em: z.string(), url: z.url() }),
  modelos: z.array(z.object({ codigo: z.string(), nome: z.string(), grupo: z.enum(["LACO_INDIVIDUAL", "LACO_EQUIPE", "VACA_PARADA"]), regulamento: z.object({ artigos: z.array(z.string()), armada: z.string(), observacoes: z.array(z.string()) }), confirmar: z.array(z.string()), modalidade: modalidadeCadastroSchema })),
});
export type Modelo = z.infer<typeof modelosSchema>["modelos"][number];
type Cancha = z.infer<typeof canchaRodeioSchema>;
type Mudar = (parte: Partial<FormularioProva>) => void;
type Partes = { valores: FormularioProva; mudar: Mudar };
const provaSalvaSchema = z.object({ modalidade: modalidadeRodeioSchema });

const trocar = <T,>(lista: readonly T[], indice: number, parte: Partial<T>): T[] => lista.map((item, posicao) => posicao === indice ? { ...item, ...parte } : item);
const semItem = <T,>(lista: readonly T[], indice: number): T[] => lista.filter((_, posicao) => posicao !== indice);
const TAMANHOS = Array.from({ length: 10 }, (_, indice) => [String(indice + 1), nomeDoTamanho(indice + 1)] as const);
const GENEROS = [["", "Qualquer pessoa"], ["F", "Só mulheres"], ["M", "Só homens"]] as const;

function Regulamento({ modelo, editavel }: { modelo: Modelo; editavel: boolean }) {
  const { regulamento: { artigos, armada, observacoes }, confirmar } = modelo;
  return <aside className="lembrete" aria-label="O que diz o regulamento"><p><strong>Regulamento Campeiro, {artigos.join(", ")}.</strong> Armada: {armada}.</p>
    {observacoes.length > 0 && <ul className="marcadores">{observacoes.map((texto) => <li key={texto}>{texto}</li>)}</ul>}
    {editavel && <><p><strong>O regulamento não fixa, confirme antes de salvar:</strong></p><ul className="marcadores">{confirmar.map((texto) => <li key={texto}>{texto}</li>)}</ul></>}</aside>;
}

function DadosDaProva({ valores: v, mudar, canchas, travada }: Partes & { canchas: readonly Cancha[]; travada: boolean }) {
  const opcoes = [["", "Escolher no dia"] as const, ...canchas.filter(({ id, ativa }) => ativa === 1 || id === v.cancha).map(({ id, nome }) => [id, nome] as const)], vaca = v.tipo_motor === "VACA_PARADA";
  return <Secao titulo="A prova" texto={travada ? "Já há gente nesta prova: o tipo e o tamanho da equipe não mudam mais." : undefined}>
    <Texto rotulo="Nome da prova" caminho="nome" valor={v.nome} maxLength={80} placeholder="Laço Dupla" largo aoMudar={(nome) => mudar({ nome })} />
    <Opcoes rotulo="Tipo" caminho="tipo_motor" valor={v.tipo_motor} travado={travada} opcoes={[{ valor: "TIRO_DE_LACO", nome: "Tiro de laço", texto: "A cavalo, atrás da rês" }, { valor: "VACA_PARADA", nome: "Vaca parada", texto: "A pé, individual" }]} aoMudar={(tipo_motor) => mudar({ tipo_motor, ...(tipo_motor === "VACA_PARADA" ? { tamanho: "1" } : {}) })} />
    <Escolha rotulo="Tamanho da equipe" caminho="tamanho_equipe" valor={v.tamanho} travado={travada || vaca} opcoes={v.tamanho ? TAMANHOS : [["", "Escolha"], ...TAMANHOS]} aoMudar={(tamanho) => mudar({ tamanho })} />
    <Escolha rotulo="Cancha" caminho="cancha_padrao_id" valor={v.cancha} opcoes={opcoes} dica="É a que vem marcada no sorteio. Pode ser trocada lá." aoMudar={(cancha) => mudar({ cancha })} />
    <Texto rotulo="Posição na lista de provas" caminho="ordem_exibicao" valor={v.ordem} numerico="numeric" maxLength={4} curto aoMudar={(ordem) => mudar({ ordem })} />
  </Secao>;
}

function QuemPodeEntrar({ valores: v, mudar }: Partes) {
  const proxima = useRef(0), mudarCategoria = (indice: number, parte: Partial<LinhaCategoria>) => mudar({ categorias: trocar(v.categorias, indice, parte) });
  return <Secao titulo="Quem pode entrar" texto={v.categorias.length ? "O competidor escolhe uma destas categorias. Todos disputam o mesmo prêmio: para prêmio separado, cadastre outra prova. A idade é contada no primeiro dia do rodeio." : "Sem categoria, qualquer competidor pode se inscrever, de qualquer idade."}>
    {v.categorias.map((categoria, indice) => { const caminho = `categorias.${indice}`, nome = categoria.nome || `Categoria ${indice + 1}`; return <fieldset key={categoria.chave} className="linha"><legend>{nome}</legend>
      <Texto rotulo="Nome da categoria" caminho={`${caminho}.nome`} valor={categoria.nome} maxLength={80} aoMudar={(texto) => mudarCategoria(indice, { nome: texto })} />
      <Texto rotulo="Idade mínima" caminho={`${caminho}.idade_min`} valor={categoria.idade_min} numerico="numeric" maxLength={3} curto placeholder="livre" aoMudar={(idade_min) => mudarCategoria(indice, { idade_min })} />
      <Texto rotulo="Idade máxima" caminho={`${caminho}.idade_max`} valor={categoria.idade_max} numerico="numeric" maxLength={3} curto placeholder="livre" aoMudar={(idade_max) => mudarCategoria(indice, { idade_max })} />
      <Escolha rotulo="Quem" caminho={`${caminho}.genero`} valor={categoria.genero} opcoes={GENEROS} aoMudar={(genero) => mudarCategoria(indice, { genero })} />
      {v.tipo_motor === "VACA_PARADA" && <Texto rotulo="Distância da raia, em metros" caminho={`${caminho}.distancia_raia_metros`} valor={categoria.distancia} numerico="decimal" maxLength={6} curto placeholder="livre" aoMudar={(distancia) => mudarCategoria(indice, { distancia })} />}
      <Texto rotulo="Preço próprio, em reais" caminho={`${caminho}.valor_override_centavos`} valor={categoria.valor} numerico="decimal" maxLength={12} curto placeholder="igual à prova" aoMudar={(valor) => mudarCategoria(indice, { valor })} />
      <Marcar rotulo="Menor de idade só entra com responsável legal" caminho={`${caminho}.exige_responsavel_menor`} marcado={categoria.responsavel} aoMudar={(responsavel) => mudarCategoria(indice, { responsavel })} />
      <ErroDe caminho={`${caminho}.id`} /><button type="button" className="link" aria-label={`Retirar a categoria ${nome}`} onClick={() => mudar({ categorias: semItem(v.categorias, indice) })}>Retirar</button></fieldset>; })}
    <ErroDe caminho="categorias" /><div className="campo campo-largo"><button type="button" onClick={() => { proxima.current += 1; mudar({ categorias: [...v.categorias, categoriaNova(`nova-${proxima.current}`)] }); }}>Incluir categoria</button></div>
  </Secao>;
}

const CRITERIOS_VOLTA = [["", "Igual à regra geral"], ["TOTAL_EQUIPE", "Soma da equipe"], ["POR_LACADOR", "Cada laçador"]] as const;
function Eliminacao({ valores: v, mudar }: Partes) {
  const equipe = v.tamanho !== "1", base = "regras.eliminacao_direta";
  // Sem critério gravado, o sistema soma a equipe. A opção mostrada é a mesma, sem alterar o que está gravado.
  const criterios = [[v.criterio === "TOTAL_EQUIPE" ? "TOTAL_EQUIPE" : "", "Soma da equipe"], ["POR_LACADOR", "Cada laçador precisa alcançar"]] as const;
  return <><Texto rotulo="Positivas na volta para seguir" caminho={`${base}.min_armadas_por_volta_para_seguir`} valor={v.minimo} numerico="numeric" maxLength={3} curto dica="Quem fizer menos do que isso sai da prova." aoMudar={(minimo) => mudar({ minimo })} />
    {equipe && <Escolha rotulo="Como contar" caminho={`${base}.criterio_positivas`} valor={v.criterio} opcoes={criterios} aoMudar={(criterio) => mudar({ criterio })} />}
    {v.regras_volta.map((regra, indice) => { const caminho = `${base}.regras_por_volta.${indice}`; return <fieldset key={indice} className="linha"><legend>{regra.volta ? `Regra própria da ${regra.volta}ª volta` : "Regra própria de uma volta"}</legend>
      <Texto rotulo="Volta" caminho={`${caminho}.numero_volta`} valor={regra.volta} numerico="numeric" maxLength={2} curto aoMudar={(volta) => mudar({ regras_volta: trocar(v.regras_volta, indice, { volta }) })} />
      <Texto rotulo="Positivas para seguir" caminho={`${caminho}.min_armadas_para_seguir`} valor={regra.minimo} numerico="numeric" maxLength={3} curto aoMudar={(minimo) => mudar({ regras_volta: trocar(v.regras_volta, indice, { minimo }) })} />
      {equipe && <Escolha rotulo="Como contar" caminho={`${caminho}.criterio_positivas`} valor={regra.criterio} opcoes={CRITERIOS_VOLTA} aoMudar={(criterio) => mudar({ regras_volta: trocar(v.regras_volta, indice, { criterio }) })} />}
      <button type="button" className="link" aria-label={`Retirar a regra ${regra.volta ? `da ${regra.volta}ª volta` : "da volta"}`} onClick={() => mudar({ regras_volta: semItem(v.regras_volta, indice) })}>Retirar</button></fieldset>; })}
    <div className="campo campo-largo"><button type="button" onClick={() => mudar({ regras_volta: [...v.regras_volta, { volta: "", minimo: "", criterio: "" }] })}>Incluir regra própria para uma volta</button></div></>;
}
function Forcas({ valores: v, mudar }: Partes) {
  const aviso = avisoDasForcas(v), letra = "ABCDEFGHIJ".split("").find((nome) => !v.forcas.some((forca) => forca.nome.trim().toUpperCase() === nome)) ?? "";
  return <><p className="campo-largo">Cada força tem a sua final, com quem ficou na faixa de positivas dela.</p>
    {v.forcas.map((forca, indice) => { const caminho = `regras.forcas.${indice}`, nome = forca.nome || String(indice + 1); return <fieldset key={indice} className="linha"><legend>Força {nome}</legend>
      <Texto rotulo="Nome" caminho={`${caminho}.nome`} valor={forca.nome} maxLength={40} curto aoMudar={(texto) => mudar({ forcas: trocar(v.forcas, indice, { nome: texto }) })} />
      <Texto rotulo="De" caminho={`${caminho}.min_armadas`} valor={forca.min} numerico="numeric" maxLength={3} curto aoMudar={(min) => mudar({ forcas: trocar(v.forcas, indice, { min }) })} />
      <Texto rotulo="Até" caminho={`${caminho}.max_armadas`} valor={forca.max} numerico="numeric" maxLength={3} curto aoMudar={(max) => mudar({ forcas: trocar(v.forcas, indice, { max }) })} />
      {v.forcas.length > 1 && <button type="button" className="link" aria-label={`Retirar a força ${nome}`} onClick={() => mudar({ forcas: semItem(v.forcas, indice) })}>Retirar</button>}</fieldset>; })}
    <ErroDe caminho="regras.forcas" /><div className="campo campo-largo"><button type="button" onClick={() => mudar({ forcas: [...v.forcas, { nome: letra, min: "", max: "" }] })}>Incluir força</button>{aviso && <p className="dica" role="status">{aviso}</p>}</div></>;
}
function Disputa({ valores: v, mudar }: Partes) {
  const equipe = v.tamanho !== "1", total = totalDigitado(v);
  return <Secao titulo="A disputa">
    <Opcoes rotulo="Formato" caminho="regras.modo_avaliacao" valor={v.modo} aoMudar={(modo) => mudar(mudarModo(v, modo))} opcoes={[{ valor: "ACUMULATIVO_FORCAS", nome: "Soma de positivas e forças", texto: "Todos laçam todas as voltas; a soma diz em qual final entram" }, { valor: "ELIMINACAO_DIRETA", nome: "Eliminação direta", texto: "Quem não alcança o mínimo da volta sai" }]} />
    <Texto rotulo="Voltas classificatórias" caminho="regras.voltas_classificatorias" valor={v.voltas} numerico="numeric" maxLength={2} curto aoMudar={(voltas) => mudar({ voltas })} />
    {!v.por_integrante && <Texto rotulo={equipe ? "Armadas de cada laçador por volta" : "Armadas por volta"} caminho="regras.armadas_por_volta" valor={v.armadas} numerico="numeric" maxLength={2} curto aoMudar={(armadas) => mudar({ armadas })} />}
    {equipe && <Marcar rotulo="Cada laçador tem um número diferente de armadas" marcado={v.por_integrante} aoMudar={(por_integrante) => mudar({ por_integrante, armadas_integrante: por_integrante ? armadasDosIntegrantes(v) : [] })} />}
    {v.por_integrante && <><fieldset className="linha"><legend>Armadas por volta</legend>{armadasDosIntegrantes(v).map((armadas, indice, todas) => <Texto key={indice} rotulo={`${indice + 1}º laçador`} caminho={`regras.armadas_por_integrante.${indice}`} valor={armadas} numerico="numeric" maxLength={2} curto aoMudar={(texto) => mudar({ armadas_integrante: todas.map((atual, posicao) => posicao === indice ? texto : atual) })} />)}</fieldset><ErroDe caminho="regras.armadas_por_integrante" /></>}
    {total !== null && <p className="campo-largo" role="status">{equipe ? "A equipe" : "O competidor"} lança <strong>{total} {total === 1 ? "armada" : "armadas"}</strong> na classificatória.</p>}
    {v.modo === "ELIMINACAO_DIRETA" ? <Eliminacao valores={v} mudar={mudar} /> : <Forcas valores={v} mudar={mudar} />}
    <Texto rotulo="Descanso, em equipes" caminho="intervalo_minimo_descanso" valor={v.descanso} numerico="numeric" maxLength={3} curto dica="Quantas equipes passam, no mínimo, entre duas chamadas do mesmo laçador ou cavalo." aoMudar={(descanso) => mudar({ descanso })} />
    <Marcar rotulo="Permitir acordo de racha na final" caminho="regras.permite_acordo_racha" marcado={v.racha} aoMudar={(racha) => mudar({ racha })} />
    <p className="dica campo-largo">Empate na final é decidido no mata-mata: uma armada para cada, até sobrar um.</p>
  </Secao>;
}
function Valores({ valores: v, mudar }: Partes) {
  return <Secao titulo="Inscrição e valores" texto="O valor é da equipe inteira. Quem já se inscreveu não paga diferença se o preço mudar.">
    <Texto rotulo="Pela internet, em reais" caminho="valor_online_centavos" valor={v.online} numerico="decimal" maxLength={12} curto aoMudar={(online) => mudar({ online })} />
    <Texto rotulo="Na secretaria, em reais" caminho="valor_balcao_centavos" valor={v.balcao} numerico="decimal" maxLength={12} curto aoMudar={(balcao) => mudar({ balcao })} />
    <fieldset className="campo campo-largo"><legend>Lotes de preço pela internet</legend>
      <p className="dica">{v.lotes.length ? `Depois do último lote vale o preço normal da internet${v.online ? `, R$ ${v.online}` : ""}. O preço da secretaria e o das categorias com valor próprio não mudam.` : "Quem se inscreve antes paga menos. Sem lotes, o preço da internet é um só."}</p>
      {v.lotes.map(({ ate, valor }, indice) => <fieldset key={indice} className="linha"><legend>{indice + 1}º lote</legend><Texto rotulo={`${indice + 1}º lote, vale até`} caminho={`lotes.${indice}.ate`} valor={mostrarData(ate)} numerico="numeric" maxLength={10} placeholder="dia/mês/ano" dica={diaPorExtenso(ate)} aoMudar={(texto) => mudar({ lotes: trocar(v.lotes, indice, { ate: lerDataDigitada(texto) }) })} />
        <Texto rotulo={`Preço do ${indice + 1}º lote, em reais`} caminho={`lotes.${indice}.valor_centavos`} valor={valor} numerico="decimal" maxLength={12} curto aoMudar={(novo) => mudar({ lotes: trocar(v.lotes, indice, { valor: novo }) })} />
        <button type="button" className="link" aria-label={`Retirar o ${indice + 1}º lote`} onClick={() => mudar({ lotes: semItem(v.lotes, indice) })}>Retirar</button></fieldset>)}
      <ErroDe caminho="lotes" />{v.lotes.length < MAXIMO_LOTES && <div className="campo campo-largo"><button type="button" onClick={() => mudar({ lotes: [...v.lotes, { ate: "", valor: "" }] })}>Incluir lote</button></div>}</fieldset>
    <Marcar rotulo="Receber inscrição com a primeira volta correndo" caminho="permite_inscricao_porteira_aberta" marcado={v.porteira_aberta} aoMudar={(porteira_aberta) => mudar({ porteira_aberta })} dica="A equipe entra na fila por encaixe, respeitando o descanso. Desmarcado, a prova recebe inscrição só até o sorteio." />
    {v.modo === "ELIMINACAO_DIRETA" && <Marcar rotulo="Permitir recompra" caminho="permite_recompra" marcado={v.recompra} aoMudar={(recompra) => mudar({ recompra })} dica="Quem foi eliminado paga de novo e volta para a disputa." />}
    {v.recompra && <><Texto rotulo="Valor da recompra, em reais" caminho="valor_recompra_centavos" valor={v.valor_recompra} numerico="decimal" maxLength={12} curto aoMudar={(valor_recompra) => mudar({ valor_recompra })} />
      <Texto rotulo="Quantas vezes por equipe" caminho="max_recompras" valor={v.max_recompras} numerico="numeric" maxLength={2} curto aoMudar={(max_recompras) => mudar({ max_recompras })} />
      <Texto rotulo="Até qual volta" caminho="regras.eliminacao_direta.volta_corte_recompra" valor={v.corte_recompra} numerico="numeric" maxLength={2} curto aoMudar={(corte_recompra) => mudar({ corte_recompra })} /></>}
  </Secao>;
}
function Premiacao({ valores: v, mudar }: Partes) {
  const fixo = v.premio === "VALOR_FIXO", base = `regras.premiacao.${fixo ? "valores_fixos_centavos" : "distribuicao_percentual"}`;
  return <Secao titulo="Premiação combinada" texto="Serve de lembrete para a comissão. O que vale é o que o diretor ou o juiz chefe assina no fim da prova.">
    <Opcoes rotulo="Como é o prêmio" caminho="regras.premiacao.tipo" valor={v.premio} aoMudar={(premio) => mudar(mudarPremio(v, premio))} opcoes={[{ valor: "VALOR_FIXO", nome: "Valor fixo por colocação" }, { valor: "PERCENTUAL_ARRECADADO", nome: "Parte do que a prova arrecadar" }]} />
    {!fixo && <Texto rotulo="Quanto da arrecadação vira prêmio, em %" caminho="regras.premiacao.percentual_pote" valor={v.pote} numerico="decimal" maxLength={6} curto aoMudar={(pote) => mudar({ pote })} />}
    {v.premios.map(({ colocacao, valor }, indice) => <div key={colocacao} className="campo-retirar"><Texto rotulo={`${nomeColocacao(colocacao)}, em ${fixo ? "reais" : "%"}`} caminho={`${base}.${colocacao}`} valor={valor} numerico="decimal" maxLength={12} curto aoMudar={(novo) => mudar({ premios: trocar(v.premios, indice, { valor: novo }) })} />
      {v.premios.length > 1 && <button type="button" className="link" aria-label={`Retirar o prêmio do ${nomeColocacao(colocacao)}`} onClick={() => mudar({ premios: semItem(v.premios, indice) })}>Retirar</button>}</div>)}
    <ErroDe caminho="regras.premiacao" /><div className="campo campo-largo"><button type="button" onClick={() => mudar({ premios: [...v.premios, { colocacao: proximaColocacao(v.premios), valor: "" }] })}>Incluir colocação</button></div>
  </Secao>;
}

/** `prova` nula é inclusão, com `inicial` vindo do modelo escolhido ou em branco. */
export function ProvaFormulario({ prova, inicial, modelo, canchas, aoMudar, aoVoltar }: { prova: ModalidadeRodeio | null; inicial?: FormularioProva; modelo: Modelo | null; canchas: readonly Cancha[]; aoMudar: () => void; aoVoltar: () => void }) {
  const { rodeio } = usarTerminal(), { aberto, avisar, concluir } = usarCadastro(), [comeco] = useState(inicial);
  const { estado, valores, dados, base, mudar, salvar } = usarFormulario({
    gravado: prova, ler: lerProva, montar: (gravada: ModalidadeRodeio | null): FormularioProva => { const pronto = gravada ? formularioDaProva(gravada) : comeco; if (!pronto) throw new Error("Prova sem ponto de partida."); return pronto; },
    exigeMotivo: (atual, nova) => atual !== null && provaExigeMotivo(atual, nova), maisNovo: (nova, anterior) => nova !== null && anterior !== null && nova.updated_at > anterior.updated_at,
  });
  // A confirmação vale só para os preços que estavam na tela: mudou o texto, pergunta de novo.
  const zerados = dados ? precosZerados(dados) : "", [confirmado, setConfirmado] = useState(""), pergunta = zerados !== "" && !(base && precosZerados(base) === zerados);
  const travada = prova !== null && temInscritos(prova);
  return <Formulario rotulo={prova ? `Alterar ${prova.nome}` : "Prova nova"} estado={estado} editavel={aberto} botao={prova ? "Salvar a prova" : "Incluir a prova"} aoVoltar={aoVoltar} impedido={(pergunta && confirmado !== zerados) || (prova !== null && !estado.alterado)}
    motivoTexto="Motivo da mudança de regra ou de valor" motivoExemplo="Comissão decidiu correr três voltas"
    antesDosBotoes={pergunta ? <div className="aviso-comissao"><label className="marcar"><input type="checkbox" checked={confirmado === zerados} onChange={(evento) => setConfirmado(evento.target.checked ? zerados : "")} />A inscrição fica sem cobrança {zerados}. É isso mesmo.</label></div> : prova !== null && !estado.alterado ? <p className="dica">Nada mudou desde a última gravação.</p> : undefined}
    aoSalvar={() => salvar((modalidade, anterior) => ({ caminho: `/api/v1/rodeios/${rodeio}/modalidades${anterior ? `/${anterior.id}/editar` : ""}`, descricao: anterior ? "mudança da prova" : "inclusão da prova", corpo: { modalidade, ...(anterior ? { versao_esperada: anterior.updated_at } : {}) }, resposta: provaSalvaSchema, prefixo: "modalidade" }),
      ({ modalidade }) => { aoMudar(); concluir({ area: "provas" }); avisar(`${modalidade.nome} ${prova ? "salva" : "incluída"}.`); })}>
    {modelo && <Regulamento modelo={modelo} editavel={aberto} />}
    <DadosDaProva valores={valores} mudar={mudar} canchas={canchas} travada={travada} /><QuemPodeEntrar valores={valores} mudar={mudar} /><Disputa valores={valores} mudar={mudar} /><Valores valores={valores} mudar={mudar} /><Premiacao valores={valores} mudar={mudar} />
  </Formulario>;
}
