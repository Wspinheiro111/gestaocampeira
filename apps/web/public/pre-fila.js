// @ts-check
// Pré-fila do parque (SPEC 9.2). A página inteira cabe em 50 KB para abrir na fila com internet ruim: sem React, sem biblioteca, sem fonte e sem imagem.
// As regras repetem as do portal e do balcão; test/pre-fila.test.ts compara as duas. Quem decide continua sendo o serviço.

/** @typedef {import("@gestao-campeira/contracts").RodeioPublico} RodeioPublico */
/** @typedef {RodeioPublico["modalidades"][number]} Modalidade */
/** @typedef {Modalidade["categorias"][number]} Categoria */
/** @typedef {{ nome: string, cpf: string, telefone: string, mascarar: boolean, aceite_em: string | null }} Responsavel */
/** @typedef {{ cpf: string, nome: string, nascimento: string, genero: string, cavalo: string, responsavel: Responsavel }} Integrante */
/** @typedef {{ modalidadeId: string, categoriaId: string, integrantes: Integrante[], aceitouTermo: boolean }} Rascunho */
/** @typedef {{ codigo: string, expira_em: string, prova: string, valor_centavos: number }} CodigoGuardado */
/** @typedef {{ tipo: "CONFIRMADO", dados: { codigo_curto: string, expira_em: string } } | { tipo: "RECUSADO" | "INCERTO", mensagem: string }} Resposta */

/* Regras, sem tocar na tela */

/** @returns {Integrante} */
export const integranteVazio = () => ({ cpf: "", nome: "", nascimento: "", genero: "", cavalo: "", responsavel: { nome: "", cpf: "", telefone: "", mascarar: false, aceite_em: null } });
/** @param {string} texto */
export const digitos = (texto) => texto.replace(/\D/g, "");
/** @param {string} cpf */
export function cpfFormatado(cpf) {
  const [a, b, c, d] = [cpf.slice(0, 3), cpf.slice(3, 6), cpf.slice(6, 9), cpf.slice(9, 11)];
  return `${a}${b && `.${b}`}${c && `.${c}`}${d && `-${d}`}`;
}
/** @param {string} cpf */
export function cpfValido(cpf) {
  if (!/^\d{11}$/.test(cpf) || /^(\d)\1{10}$/.test(cpf)) return false;
  /** @param {number} tamanho */
  const digito = (tamanho) => { let soma = 0; for (let i = 0; i < tamanho; i++) soma += Number(cpf.charAt(i)) * (tamanho + 1 - i); const resto = soma * 10 % 11; return resto === 10 ? 0 : resto; };
  return digito(9) === Number(cpf.charAt(9)) && digito(10) === Number(cpf.charAt(10));
}
/** @param {string} data */
export function dataCivil(data) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(data)) return false;
  const lida = new Date(`${data}T00:00:00.000Z`);
  return Number.isFinite(lida.getTime()) && lida.toISOString().slice(0, 10) === data;
}
/** Só números, sempre dia, mês e ano. Completa e possível vira data civil; senão volta como está. @param {string} texto */
export function lerData(texto) {
  const numeros = digitos(texto).slice(0, 8), partes = [numeros.slice(0, 2), numeros.slice(2, 4), numeros.slice(4)], civil = [...partes].reverse().join("-");
  return dataCivil(civil) ? civil : partes.filter(Boolean).join("/");
}
/** @param {string} valor */
export const mostrarData = (valor) => dataCivil(valor) ? valor.split("-").reverse().join("/") : valor;
/** Idade no primeiro dia do rodeio. @param {string} nascimento @param {string} inicio */
export function idadeNoRodeio(nascimento, inicio) {
  if (!dataCivil(nascimento) || nascimento > inicio) return null;
  return Number(inicio.slice(0, 4)) - Number(nascimento.slice(0, 4)) - (inicio.slice(5) < nascimento.slice(5) ? 1 : 0);
}
/** @param {Integrante} integrante @param {Categoria | null} categoria @param {string} inicio */
export function exigeResponsavel(integrante, categoria, inicio) {
  const idade = idadeNoRodeio(integrante.nascimento, inicio);
  return categoria?.exige_responsavel_menor === true || (idade !== null && idade < 18);
}
/** @param {Pick<Categoria, "idade_min" | "idade_max">} categoria */
export function faixa({ idade_min, idade_max }) {
  if (idade_min !== null && idade_max !== null) return `de ${idade_min} a ${idade_max} anos`;
  return idade_min !== null ? `a partir de ${idade_min} anos` : idade_max !== null ? `até ${idade_max} anos` : "sem limite de idade";
}
/** @param {number} centavos */
export const reais = (centavos) => (centavos / 100).toLocaleString("pt-BR", { style: "currency", currency: "BRL" });
/** O que esta pessoa paga no balcão. @param {Modalidade} modalidade @param {string} categoriaId */
export const valorNoBalcao = (modalidade, categoriaId) => (modalidade.categorias.find(({ id }) => id === categoriaId)?.preco ?? modalidade.preco).balcao_centavos;
/** Por que não dá para gerar código agora; nulo quando dá. @param {RodeioPublico} rodeio */
export function motivoFechado({ status, modalidades }) {
  if (status === "CANCELADO_CHUVA") return "Rodeio cancelado por chuva.";
  if (status !== "INSCRICOES_ABERTAS" && status !== "EM_ANDAMENTO") return "As inscrições deste rodeio terminaram.";
  return modalidades.some(({ porteira_aberta }) => porteira_aberta) ? null : "Nenhuma prova está recebendo inscrição agora.";
}

/** @param {Integrante} integrante @param {Categoria | null} categoria @param {string} inicio */
function faltasDoLacador(integrante, categoria, inicio) {
  const faltas = [], { responsavel } = integrante, idade = idadeNoRodeio(integrante.nascimento, inicio);
  if (!cpfValido(integrante.cpf)) faltas.push(integrante.cpf.length === 11 ? "o CPF não confere, revise os números" : "informe o CPF");
  if (!integrante.nome.trim()) faltas.push("informe o nome");
  if (!integrante.nascimento) faltas.push("informe a data de nascimento");
  else if (idade === null) faltas.push("confira a data de nascimento, em dia, mês e ano");
  if (categoria?.genero && !integrante.genero) faltas.push("informe se é homem ou mulher");
  else if (categoria?.genero && integrante.genero !== categoria.genero) faltas.push(`a categoria ${categoria.nome} é só para ${categoria.genero === "M" ? "homens" : "mulheres"}`);
  if (categoria && idade !== null && ((categoria.idade_min !== null && idade < categoria.idade_min) || (categoria.idade_max !== null && idade > categoria.idade_max)))
    faltas.push(`tem ${idade} anos no início do rodeio, e a categoria ${categoria.nome} é ${faixa(categoria)}`);
  if (exigeResponsavel(integrante, categoria, inicio)) {
    if (!responsavel.nome.trim()) faltas.push("informe o nome do responsável legal");
    if (!cpfValido(responsavel.cpf)) faltas.push("informe um CPF válido do responsável legal");
    else if (responsavel.cpf === integrante.cpf) faltas.push("o responsável legal precisa ser outra pessoa");
    if (!responsavel.aceite_em) faltas.push("marque a autorização do responsável legal");
  }
  return faltas;
}
/** @param {Integrante} integrante @param {Categoria | null} categoria @param {string} inicio @param {string} versaoResponsavel */
function membro(integrante, categoria, inicio, versaoResponsavel) {
  const { responsavel } = integrante, cavalo = integrante.cavalo.trim(), telefone = responsavel.telefone.trim();
  return { cpf: integrante.cpf, nome: integrante.nome.trim(), data_nascimento: integrante.nascimento, ...(integrante.genero ? { genero: integrante.genero } : {}), ...(cavalo ? { nome_cavalo_opcional: cavalo } : {}),
    ...(exigeResponsavel(integrante, categoria, inicio) ? { consentimento: { responsavel_legal_nome: responsavel.nome.trim(), responsavel_legal_cpf: responsavel.cpf, ...(telefone ? { responsavel_legal_telefone: telefone } : {}),
      consentimento_lgpd_em: responsavel.aceite_em, consentimento_lgpd_versao: versaoResponsavel, mascarar_nome_publico: responsavel.mascarar ? 1 : 0 } } : {}) };
}
/** Monta o pedido ou diz tudo o que falta, na ordem da tela. @param {RodeioPublico} rodeio @param {Rascunho} rascunho @param {string} versaoResponsavel */
export function montarPreFila(rodeio, { modalidadeId, categoriaId, integrantes, aceitouTermo }, versaoResponsavel) {
  const modalidade = rodeio.modalidades.find(({ id }) => id === modalidadeId);
  if (!modalidade) return { faltas: ["Escolha a modalidade."], corpo: null };
  const categoria = modalidade.categorias.find(({ id }) => id === categoriaId) ?? null, faltas = modalidade.categorias.length && !categoria ? ["Escolha a categoria."] : [];
  integrantes.forEach((integrante, indice) => {
    const quem = integrante.nome.trim() || (integrantes.length > 1 ? `Laçador ${indice + 1}` : "Laçador");
    for (const falta of faltasDoLacador(integrante, categoria, rodeio.data_inicio)) faltas.push(`${quem}: ${falta}.`);
    if (integrante.cpf.length === 11 && integrantes.findIndex(({ cpf }) => cpf === integrante.cpf) < indice) faltas.push(`${quem}: este CPF já está na equipe.`);
  });
  if (!aceitouTermo) faltas.push("Leia e aceite o termo de inscrição.");
  if (faltas.length) return { faltas, corpo: null };
  return { faltas, corpo: { modalidade_id: modalidade.id, ...(categoria ? { categoria_id: categoria.id } : {}), membros: integrantes.map((integrante) => membro(integrante, categoria, rodeio.data_inicio, versaoResponsavel)), termo_aceite_versao: rodeio.termo.versao } };
}

/** UUIDv7: hora em milissegundos e o resto sorteado. Funciona também em celular antigo, sem `randomUUID`. */
export function novoIdentificador(agora = Date.now(), sorteio = crypto.getRandomValues(new Uint8Array(16))) {
  const hora = agora.toString(16).padStart(12, "0"), bytes = Array.from(sorteio, (byte) => byte.toString(16).padStart(2, "0")).join("");
  return `${hora.slice(0, 8)}-${hora.slice(8)}-7${bytes.slice(0, 3)}-${((sorteio[2] ?? 0) & 3 | 8).toString(16)}${bytes.slice(6, 9)}-${bytes.slice(12, 24)}`;
}

/** Repetir o mesmo corpo depois de uma falha devolve o mesmo código. @param {string} endereco @param {object} corpo @returns {Promise<Resposta>} */
export async function enviar(endereco, corpo, limiteMs = 30_000) {
  const controle = new AbortController(), alarme = setTimeout(() => controle.abort(), limiteMs);
  try {
    const resposta = await fetch(endereco, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(corpo), cache: "no-store", redirect: "error", signal: controle.signal });
    const dados = await resposta.json().catch(() => null);
    if (resposta.ok) return /^[A-HJ-NP-Z2-9]{4}$/.test(dados?.codigo_curto) && Date.parse(dados.expira_em) ? { tipo: "CONFIRMADO", dados } : { tipo: "INCERTO", mensagem: "A resposta chegou incompleta." };
    if (resposta.status === 429) return { tipo: "INCERTO", mensagem: "Muita gente pedindo código ao mesmo tempo. Aguarde um minuto e tente de novo." };
    return { tipo: resposta.status < 500 && resposta.status !== 408 ? "RECUSADO" : "INCERTO", mensagem: typeof dados?.erro === "string" ? dados.erro : "Não foi possível completar a solicitação." };
  } catch { return { tipo: "INCERTO", mensagem: "Sem resposta do serviço. Confira a internet do aparelho." }; } finally { clearTimeout(alarme); }
}
/** @param {() => Promise<Resposta>} tentar */
export async function insistir(tentar, esperasMs = [2000, 4000, 8000]) {
  let resposta = await tentar();
  for (const espera of esperasMs) {
    if (resposta.tipo !== "INCERTO") break;
    await new Promise((resolver) => setTimeout(resolver, espera));
    resposta = await tentar();
  }
  return resposta;
}

/* Neste aparelho fica só o código, a validade, a prova e o valor. Nunca nome, CPF ou data de nascimento. */

/** @param {string} slug */
const chave = (slug) => `gestaocampeira:pre-fila:${slug}`;
/** @param {Pick<Storage, "getItem">} armario @param {string} slug @param {number} agora @returns {CodigoGuardado[]} */
export function codigosGuardados(armario, slug, agora) {
  try {
    const lista = JSON.parse(armario.getItem(chave(slug)) ?? "[]");
    return Array.isArray(lista) ? lista.filter((item) => typeof item?.codigo === "string" && typeof item.prova === "string" && typeof item.valor_centavos === "number" && Date.parse(item.expira_em) > agora) : [];
  } catch { return []; }
}
/** @param {Pick<Storage, "getItem" | "setItem">} armario @param {string} slug @param {CodigoGuardado} novo @param {number} agora */
export function guardarCodigo(armario, slug, novo, agora) {
  const lista = [novo, ...codigosGuardados(armario, slug, agora).filter(({ codigo }) => codigo !== novo.codigo)].slice(0, 5);
  try { armario.setItem(chave(slug), JSON.stringify(lista)); } catch { /* sem espaço ou em modo privado: o código continua na tela */ }
  return lista;
}

/* Tela */

/**
 * @template {keyof HTMLElementTagNameMap} T
 * @param {T} marca @param {Partial<HTMLElementTagNameMap[T]>} dados @param {(Node | string | null | false)[]} filhos
 */
function criar(marca, dados, ...filhos) {
  const elemento = document.createElement(marca);
  Object.assign(elemento, dados);
  for (const filho of filhos) if (filho) elemento.append(filho);
  return elemento;
}

/** @param {HTMLElement} tela */
function iniciar(tela) {
  const { api = "", slug = "", termoResponsavel = "", versaoResponsavel = "" } = tela.dataset, publico = `${api}/api/v1/publico/rodeios/${encodeURIComponent(slug)}`;
  /** @type {RodeioPublico | null} */ let rodeio = null;
  /** @type {Rascunho} */ let rascunho = { modalidadeId: "", categoriaId: "", integrantes: [], aceitouTermo: false };
  let ocupado = false;

  /** @param {(Node | string)[]} partes */
  const mostrar = (...partes) => tela.replaceChildren(...partes);
  /** @param {string} titulo @param {string} texto @param {Node[]} resto */
  const recado = (titulo, texto, ...resto) => mostrar(criar("h2", {}, titulo), criar("p", { role: "status" }, texto), ...resto);
  const hora = new Intl.DateTimeFormat("pt-BR", { timeZone: "America/Sao_Paulo", hour: "2-digit", minute: "2-digit" });

  async function abrir() {
    const controle = new AbortController(), alarme = setTimeout(() => controle.abort(), 20_000);
    try {
      const resposta = await fetch(publico, { cache: "no-store", redirect: "error", signal: controle.signal });
      if (resposta.status === 404) return recado("Rodeio não encontrado", "Confira o endereço do cartaz ou procure a secretaria.");
      const dados = await resposta.json();
      if (!resposta.ok || !Array.isArray(dados?.modalidades)) throw new Error("resposta incompleta");
      rodeio = dados;
      const nome = document.getElementById("rodeio"); if (nome) nome.textContent = dados.nome;
      return true;
    } catch { recado("Sem conexão com o serviço", "Confira a internet do aparelho. Na secretaria a inscrição também é feita sem código.", criar("button", { type: "button", className: "principal", onclick: () => void abrirFormulario() }, "Tentar de novo")); } finally { clearTimeout(alarme); }
  }
  async function abrirFormulario() { recado("Abrindo as provas…", ""); if (await abrir()) formulario(); }
  function lerGuardados() { try { return codigosGuardados(localStorage, slug, Date.now()); } catch { return []; } }

  /** @param {string} rotulo @param {Partial<HTMLInputElement>} dados @param {(campo: HTMLInputElement) => void} aoDigitar */
  const campo = (rotulo, dados, aoDigitar) => criar("label", {}, rotulo, criar("input", { autocomplete: "off", ...dados, oninput: ({ target }) => { if (target instanceof HTMLInputElement) aoDigitar(target); } }));
  /** Escreve de volta só quando muda, para o cursor não pular. @param {HTMLInputElement} campo @param {string} valor */
  const escrever = (campo, valor) => { if (campo.value !== valor) campo.value = valor; };
  /** @param {string} rotulo @param {string} valor @param {(cpf: string) => void} guardar */
  const campoCpf = (rotulo, valor, guardar) => campo(rotulo, { inputMode: "numeric", placeholder: "000.000.000-00", value: cpfFormatado(valor) }, (alvo) => { const cpf = digitos(alvo.value).slice(0, 11); guardar(cpf); escrever(alvo, cpfFormatado(cpf)); });
  /** @param {string} rotulo @param {boolean} marcado @param {(marcado: boolean) => void} guardar */
  const caixa = (rotulo, marcado, guardar) => criar("label", { className: "marcar" }, criar("input", { type: "checkbox", checked: marcado, onchange: ({ target }) => { if (target instanceof HTMLInputElement) guardar(target.checked); } }), rotulo);
  /** @param {string} grupo @param {boolean} marcado @param {string} titulo @param {string} detalhe @param {string} valor @param {boolean} fechada @param {() => void} aoEscolher */
  const opcao = (grupo, marcado, titulo, detalhe, valor, fechada, aoEscolher) => criar("label", { className: "opcao" }, criar("input", { type: "radio", name: grupo, checked: marcado, disabled: fechada, onchange: aoEscolher }), criar("span", {}, criar("strong", {}, titulo), criar("small", {}, detalhe)), criar("b", {}, valor));

  /** @param {Integrante} integrante @param {number} indice @param {Categoria | null} categoria @param {string} inicio */
  function lacador(integrante, indice, categoria, inicio) {
    const { responsavel } = integrante, total = rascunho.integrantes.length;
    const motivo = criar("p", { className: "nota" });
    const bloco = criar("fieldset", { className: "responsavel" }, criar("legend", {}, "Responsável legal"), motivo,
      campo("Nome do responsável", { maxLength: 200, value: responsavel.nome }, ({ value }) => { responsavel.nome = value; }),
      campoCpf("CPF do responsável", responsavel.cpf, (cpf) => { responsavel.cpf = cpf; }),
      campo("Telefone (opcional)", { maxLength: 30, inputMode: "tel", value: responsavel.telefone }, ({ value }) => { responsavel.telefone = value; }),
      criar("p", {}, `“${termoResponsavel}”`),
      caixa("Sou o responsável legal, li e autorizo", responsavel.aceite_em !== null, (marcado) => { responsavel.aceite_em = marcado ? new Date().toISOString() : null; }),
      caixa("Em público, mostrar só o primeiro nome e as iniciais", responsavel.mascarar, (marcado) => { responsavel.mascarar = marcado; }));
    const conferirIdade = () => {
      const idade = idadeNoRodeio(integrante.nascimento, inicio);
      bloco.hidden = !exigeResponsavel(integrante, categoria, inicio);
      motivo.textContent = idade === null || idade >= 18 ? "Esta categoria pede a autorização do responsável legal." : `Com ${idade} anos no início do rodeio, precisa da autorização do responsável legal.`;
    };
    conferirIdade();
    const genero = categoria?.genero && criar("label", {}, "Homem ou mulher", criar("select", { onchange: ({ target }) => { if (target instanceof HTMLSelectElement) integrante.genero = target.value; } }, ...[["", "Escolha"], ["M", "Homem"], ["F", "Mulher"]].map(([value = "", rotulo = ""]) => criar("option", { value, selected: value === integrante.genero }, rotulo))));
    return criar("fieldset", { className: "lacador" }, criar("legend", {}, total > 1 ? `Laçador ${indice + 1}` : "Laçador"),
      campoCpf("CPF", integrante.cpf, (cpf) => { integrante.cpf = cpf; }),
      campo("Nome completo", { maxLength: 200, autocapitalize: "words", value: integrante.nome }, ({ value }) => { integrante.nome = value; }),
      campo("Data de nascimento", { inputMode: "numeric", placeholder: "dia/mês/ano", value: mostrarData(integrante.nascimento) }, (alvo) => { integrante.nascimento = lerData(alvo.value); escrever(alvo, mostrarData(integrante.nascimento)); conferirIdade(); }),
      genero ?? null, campo("Cavalo (opcional)", { maxLength: 200, value: integrante.cavalo }, ({ value }) => { integrante.cavalo = value; }), bloco);
  }

  function formulario(aviso = "") {
    if (!rodeio) return;
    const atual = rodeio, motivo = motivoFechado(atual);
    if (motivo) return recado("Pré-fila fechada", `${motivo} Procure a secretaria.`);
    const categorias = criar("div", {}), equipe = criar("div", {}), avisos = criar("div", { className: "avisos", tabIndex: -1 });
    const botao = criar("button", { type: "submit", className: "principal" }, "Gerar meu código");
    const escolhida = () => atual.modalidades.find(({ id, porteira_aberta }) => id === rascunho.modalidadeId && porteira_aberta);
    /** @param {string} titulo @param {(Node | string)[]} corpo */
    const avisar = (titulo, ...corpo) => { avisos.replaceChildren(criar("div", { className: "aviso", role: "alert" }, criar("strong", {}, titulo), ...corpo)); avisos.focus(); };

    function desenharEquipe() {
      const modalidade = escolhida(), categoria = modalidade?.categorias.find(({ id }) => id === rascunho.categoriaId) ?? null, pronta = modalidade && (modalidade.categorias.length === 0 || categoria !== null);
      equipe.replaceChildren(...(pronta ? [...rascunho.integrantes.map((integrante, indice) => lacador(integrante, indice, categoria, atual.data_inicio)),
        criar("fieldset", {}, criar("legend", {}, "Termo de inscrição"), criar("p", {}, atual.termo.texto), caixa("Li e aceito o termo de inscrição", rascunho.aceitouTermo, (marcado) => { rascunho.aceitouTermo = marcado; }))] : []));
      botao.hidden = !pronta;
    }
    function desenharCategorias() {
      const modalidade = escolhida();
      categorias.replaceChildren(...(modalidade?.categorias.length ? [criar("fieldset", {}, criar("legend", {}, "Categoria"), ...modalidade.categorias.map((item) => opcao("categoria", item.id === rascunho.categoriaId, item.nome, faixa(item), reais(item.preco.balcao_centavos), false, () => { rascunho.categoriaId = item.id; avisos.replaceChildren(); desenharEquipe(); })))] : []));
      desenharEquipe();
    }
    /** @param {Modalidade} modalidade */
    function escolher(modalidade) {
      rascunho.modalidadeId = modalidade.id; rascunho.categoriaId = modalidade.categorias.length === 1 ? modalidade.categorias[0]?.id ?? "" : "";
      rascunho.integrantes = Array.from({ length: modalidade.tamanho_equipe }, (_, indice) => rascunho.integrantes[indice] ?? integranteVazio());
      avisos.replaceChildren(); desenharCategorias();
    }
    /** @param {Modalidade} modalidade @param {{ client_mutation_id: string }} corpo */
    async function mandar(modalidade, corpo) {
      if (ocupado) return;
      ocupado = true; avisos.replaceChildren(); campos.disabled = true; botao.hidden = false; botao.disabled = true; botao.textContent = "Gerando o código…";
      const resposta = await insistir(() => enviar(`${publico}/pre-fila`, corpo));
      ocupado = false; botao.disabled = false; botao.textContent = "Gerar meu código";
      if (resposta.tipo === "CONFIRMADO") {
        const novo = { codigo: resposta.dados.codigo_curto, expira_em: resposta.dados.expira_em, prova: modalidade.nome, valor_centavos: valorNoBalcao(modalidade, rascunho.categoriaId) };
        rascunho = { modalidadeId: "", categoriaId: "", integrantes: [], aceitouTermo: false };
        let lista = [novo]; try { lista = guardarCodigo(localStorage, slug, novo, Date.now()); } catch { /* navegador sem armazenamento */ }
        return codigo(lista);
      }
      if (resposta.tipo === "RECUSADO") { campos.disabled = false; if (await abrir()) formulario(resposta.mensagem); return; }
      botao.hidden = true;
      avisar("Ainda sem confirmação", criar("p", {}, resposta.mensagem), criar("div", { className: "botoes" }, criar("button", { type: "button", className: "principal", onclick: () => void mandar(modalidade, corpo) }, "Tentar de novo"),
        criar("button", { type: "button", className: "link", onclick: () => { campos.disabled = false; botao.hidden = false; avisos.replaceChildren(); } }, "Corrigir os dados")));
    }

    const campos = criar("fieldset", { className: "campos" }, criar("fieldset", {}, criar("legend", {}, "Prova"), ...atual.modalidades.map((item) => {
      const valores = item.categorias.length ? item.categorias.map(({ preco }) => preco.balcao_centavos) : [item.preco.balcao_centavos], menor = Math.min(...valores), formacao = ["Individual", "Dupla", "Trio", "Quarteto"][item.tamanho_equipe - 1] ?? `Equipe de ${item.tamanho_equipe}`;
      return opcao("modalidade", item.id === rascunho.modalidadeId, item.nome, item.porteira_aberta ? formacao : `${formacao}. Porteira fechada`, `${valores.some((valor) => valor !== menor) ? "a partir de " : ""}${reais(menor)}`, !item.porteira_aberta, () => escolher(item));
    })), categorias, equipe);
    desenharCategorias();
    mostrar(criar("p", { className: "entrada" }, "Preencha enquanto espera. No fim aparece um código de 4 letras e números para dizer no balcão e pagar."),
      criar("form", { noValidate: true, onsubmit: (evento) => {
        evento.preventDefault();
        const modalidade = escolhida(), { faltas, corpo } = montarPreFila(atual, rascunho, versaoResponsavel);
        if (!modalidade || !corpo) return avisar("Falta resolver:", criar("ul", {}, ...faltas.map((falta) => criar("li", {}, falta))));
        void mandar(modalidade, { client_mutation_id: novoIdentificador(), ...corpo });
      } }, campos, avisos, botao));
    if (aviso) avisar("O código não foi gerado", criar("p", {}, aviso));
  }

  /** @param {CodigoGuardado[]} lista */
  function codigo([atual, ...outros]) {
    if (!atual) return;
    /** @param {CodigoGuardado} item */
    const validade = ({ expira_em }) => `Vale até ${hora.format(new Date(expira_em))}`;
    const quadro = criar("section", { className: "codigo", tabIndex: -1 }, criar("p", {}, "Diga este código na secretaria"), criar("strong", { ariaLabel: atual.codigo.split("").join(" ") }, atual.codigo), criar("p", {}, `${atual.prova}. ${reais(atual.valor_centavos)}`), criar("p", {}, validade(atual)));
    mostrar(quadro, criar("p", { className: "aviso" }, "A equipe só entra na prova depois de pagar no balcão. O código sozinho não garante a vaga."),
      ...(outros.length ? [criar("h2", {}, "Outros códigos deste aparelho"), criar("ul", { className: "outros" }, ...outros.map((item) => criar("li", {}, criar("strong", {}, item.codigo), criar("span", {}, `${item.prova}. ${validade(item)}`))))] : []),
      criar("button", { type: "button", className: "secundario", onclick: () => void abrirFormulario() }, "Fazer código para outra equipe"));
    quadro.scrollIntoView({ block: "start" }); quadro.focus({ preventScroll: true });
  }
  // Quem já tem código vê o código primeiro, sem esperar o serviço.
  const guardados = lerGuardados();
  if (guardados.length) codigo(guardados); else void abrirFormulario();
}

if (typeof document !== "undefined") { const tela = document.getElementById("tela"); if (tela) iniciar(tela); }
