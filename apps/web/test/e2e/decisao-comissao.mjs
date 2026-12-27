import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { v7 } from "uuid";
import { C1, INDIVIDUAL, PINS, RODEIO, SLUG, montarAmbiente } from "./ambiente.mjs";

// Quinto fluxo da SPEC com nuvem, Hub e web reais: revisão com PIN, forças A, B e C, acordo de racha, botão de pânico sem internet e fechamento com o piso abatido.
// As contas daqui são refeitas à mão, a partir dos preços do cadastro, e não lidas do sistema.
const ONLINE = 10_000, BALCAO = 12_000, SPLIT = 400, PROVEDOR = 199, PISO = 40_000, TROCO = 50_000;
const ambiente = await montarAmbiente("decisao-comissao", { preparar: db => {
  const regras = JSON.parse(db.prepare("select config_regras_json as regras from modalidades where id = ?").get(INDIVIDUAL).regras);
  Object.assign(regras, { armadas_por_volta: 2, voltas_classificatorias: 1, forcas: [{ nome: "A", min_armadas: 2, max_armadas: 2 }, { nome: "B", min_armadas: 1, max_armadas: 1 }, { nome: "C", min_armadas: 0, max_armadas: 0 }] });
  db.prepare("update modalidades set intervalo_minimo_descanso = 0, config_regras_json = ? where id = ?").run(JSON.stringify(regras), INDIVIDUAL);
} });
try {
  const { origemHub, origemNuvem, origemWeb, consultar, capturar, semRolagemLateral, esperar, naNuvem, noHub } = ambiente;
  const PROVA = "Tiro de Laço Individual", centavos = texto => { const numero = Number(texto.replace(/[^\d]/g, "")); return /[-−]/.test(texto) ? -numero : numero; };
  const cpfDe = numero => { const digito = valor => { const resto = [...valor].reduce((soma, algarismo, i) => soma + Number(algarismo) * (valor.length + 1 - i), 0) * 10 % 11; return resto === 10 ? 0 : resto; }; const base = `931${String(numero).padStart(6, "0")}`, primeiro = `${base}${digito(base)}`; return `${primeiro}${digito(primeiro)}`; };
  const pessoa = (numero, nome) => ({ cpf: cpfDe(numero), nome: `${nome} Teste Comissão`, data_nascimento: `19${70 + numero}-03-1${numero % 10}`, genero: "M" });

  // Antes do início: quatro compras online pagas, uma delas estornada, e uma que ninguém pagou.
  const { termo } = await naNuvem(`/publico/rodeios/${SLUG}`), pagador = pessoa(20, "Pagador");
  const comprar = async membro => (await naNuvem(`/publico/rodeios/${SLUG}/checkout`, { dados: { client_mutation_id: v7(), modalidade_id: INDIVIDUAL, membros: [membro], metodo: "PIX", pagador: { nome: pagador.nome, cpf: pagador.cpf }, termo_aceite_versao: termo.versao, ciente_sem_reembolso: true } })).inscricao_id;
  const online = []; for (const [indice, nome] of ["Adão", "Breno", "Cirilo", "Desistente"].entries()) { const id = await comprar(pessoa(indice + 1, nome)); await ambiente.avisarPagamento(id); online.push(id); }
  const estornada = online.pop(); await ambiente.avisarPagamento(estornada, "ESTORNADO"); await comprar(pessoa(5, "Esquecido"));

  await ambiente.iniciarRodeio();
  // No parque: quatro inscrições na secretaria, com formas de pagamento diferentes.
  const secretaria = await ambiente.entrarNoHub(PINS.SECRETARIA), diretor = await ambiente.entrarNoHub(PINS.DIRETOR), juiz = await ambiente.entrarNoHub(PINS.JUIZ);
  const { sessao_id: caixa } = await noHub("/financeiro/caixa/abrir", { token: secretaria, dados: { client_mutation_id: v7(), rodeio_id: RODEIO, device_id: "balcao-e2e", saldo_inicial_centavos: TROCO } });
  const balcao = []; for (const [indice, metodo] of ["DINHEIRO", "DINHEIRO", "PIX", "CARTAO_DEBITO"].entries()) balcao.push((await noHub(`/rodeios/${RODEIO}/inscricoes/turbo`, { token: secretaria, dados: { client_mutation_id: v7(), modalidade_id: INDIVIDUAL, membros: [pessoa(11 + indice, ["Euclides", "Firmino", "Genuíno", "Horácio"][indice])], sessao_caixa_id: caixa, device_id: "balcao-e2e", metodo, valor_previsto_centavos: BALCAO } })).inscricao_id);

  /** Entra pelo PIN. O Hub aceita poucas entradas por minuto: esperar faz parte. */
  async function entrar(pagina, segredo, botao, campo, rota = `${origemHub}/api/v1/auth/login-pin`) {
    for (let tentativa = 0; ; tentativa += 1) {
      const resposta = pagina.waitForResponse(item => item.url() === rota && item.request().method() === "POST");
      await pagina.getByLabel(campo).fill(segredo); await pagina.getByRole("button", { name: botao }).click();
      const recebida = await resposta;
      if (recebida.status() !== 429) { assert.ok(recebida.ok(), `entrada recusada: ${recebida.status()}`); return; }
      assert.ok(tentativa < 8, "o limite de entradas não liberou"); await pagina.waitForTimeout(10_000);
    }
  }
  const novaMesa = async () => (await ambiente.novoAparelho({ viewport: { width: 1280, height: 900 } })).newPage();
  const comissao = await novaMesa(), direcao = await novaMesa(), cabine = await novaMesa();
  for (const [pagina, pin] of [[comissao, PINS.JUIZ_CHEFE], [direcao, PINS.DIRETOR]]) { await pagina.goto(`${origemWeb}/painel/rodeio?rodeio=${RODEIO}`); await entrar(pagina, pin, /^(Abrir o painel|Continuar)$/, "Seu PIN"); }
  const recado = (pagina, texto) => pagina.getByRole("status").getByText(texto, { exact: false }).waitFor();
  const assinar = async (escopo, botao, motivo, pin) => { await escopo.getByLabel("Motivo", { exact: true }).fill(motivo); if (pin) await escopo.getByLabel("Seu PIN").fill(pin); await escopo.getByRole("button", { name: botao, exact: true }).click(); };
  const provaEm = pagina => pagina.getByRole("listitem").filter({ has: pagina.getByRole("heading", { name: PROVA, level: 3 }) });
  const finalEm = (pagina, forca) => provaEm(pagina).getByRole("listitem").filter({ has: pagina.getByRole("heading", { name: new RegExp(`^Final da Força ${forca}`) }) });

  // Só entram na ordem as sete equipes pagas: três do portal e quatro da secretaria.
  await direcao.getByRole("button", { name: `Sortear a ordem de ${PROVA}` }).click(); await direcao.getByRole("group", { name: `Confirmar o sorteio de ${PROVA}` }).getByLabel("Cancha").selectOption(C1);
  await direcao.getByRole("button", { name: "Sortear agora" }).click(); await recado(direcao, "ordem sorteada com 7 equipes");
  const ordem = () => consultar("hub", "select o.inscricao_id, o.volta_id, o.competidor_atual_id, o.status, o.posicao, i.codigo_formacao as codigo, c.nome from ordem_chamada o join inscricoes i on i.id = o.inscricao_id join inscricao_membros m on m.inscricao_id = i.id join competidores c on c.id = m.competidor_id join voltas_baterias v on v.id = o.volta_id where i.modalidade_id = ? and v.status = 'EM_ANDAMENTO' order by o.posicao", INDIVIDUAL);
  assert.deepEqual(ordem().map(({ inscricao_id }) => inscricao_id).sort(), [...online, ...balcao].sort());
  const chamar = async () => { const agora = ordem().find(({ status }) => status === "NA_BRETE"); if (agora) return agora; const alvo = ordem().find(({ status }) => status === "AGUARDANDO"); await noHub(`/canchas/${C1}/chamar-proximo`, { token: diretor, dados: { client_mutation_id: v7(), device_id: "narrador-e2e", esperada: { volta_id: alvo.volta_id, inscricao_id: alvo.inscricao_id } } }); return ordem().find(({ inscricao_id }) => inscricao_id === alvo.inscricao_id); };
  const jogar = async (...resultados) => { const item = await chamar(); for (const [indice, resultado_binario] of resultados.entries()) await noHub(`/canchas/${C1}/julgamentos`, { token: juiz, dados: { client_mutation_id: v7(), volta_id: item.volta_id, inscricao_id: item.inscricao_id, competidor_id: item.competidor_atual_id, numero_tentativa: indice + 1, resultado_binario, device_id: "tablet-e2e", occurred_at: new Date().toISOString() } }); return item; };
  const P = "POSITIVA", N = "NEGATIVA", [a1, a2] = [await jogar(P, P), await jogar(P, N)], doisB = [await jogar(P, N), await jogar(N, P), await jogar(P, N)], doisC = [await jogar(N, N), await jogar(N, N)];

  // Revisão: só o PIN de quem assina vale. O do narrador é recusado e a armada fica como estava; o do juiz chefe corrige e muda a equipe de força.
  await provaEm(comissao).getByRole("button", { name: /^Conferir/ }).click();
  const homologar = comissao.getByRole("region", { name: "Homologação" }), revisao = comissao.locator(".linha-revisao"), linha = comissao.getByRole("row").filter({ has: comissao.getByRole("rowheader").getByText(a2.codigo, { exact: true }) });
  await homologar.getByText("Final da Força A com 1 equipe.").waitFor(); await linha.getByRole("cell", { name: "Força B" }).waitFor(); await capturar(comissao, "1-antes-da-revisao");
  await comissao.getByRole("button", { name: `Revisar armada 2 de ${a2.nome}, NEGATIVA` }).click(); await revisao.getByLabel("POSITIVA", { exact: true }).check();
  const armadasDe = item => consultar("hub", "select resultado_binario as resultado, is_superseded as trocada from julgamentos where volta_id = ? and inscricao_id = ? and numero_tentativa = 2 order by is_superseded desc", item.volta_id, item.inscricao_id);
  await assinar(revisao, "Assinar a revisão", "Bandeira confirmou a armada no vídeo", PINS.NARRADOR); await revisao.getByRole("alert").waitFor(); assert.deepEqual(armadasDe(a2), [{ resultado: N, trocada: 0 }]); await capturar(comissao, "2-pin-recusado");
  await revisao.getByLabel("Seu PIN").fill(PINS.JUIZ_CHEFE); await revisao.getByRole("button", { name: "Assinar a revisão" }).click(); await recado(comissao, "vale POSITIVA"); await linha.getByRole("cell", { name: "Força A" }).waitFor();
  // A versão anterior continua no banco, marcada como trocada.
  assert.deepEqual(armadasDe(a2), [{ resultado: N, trocada: 1 }, { resultado: P, trocada: 0 }]);
  for (const texto of ["Final da Força A com 2 equipes.", "Final da Força B com 3 equipes.", "Final da Força C com 2 equipes."]) await homologar.getByText(texto).waitFor();
  await homologar.getByLabel("Conferi os resultados desta volta").check(); await capturar(comissao, "3-homologar-forcas");
  await assinar(homologar, "Homologar a volta", "Resultados conferidos pela comissão", PINS.JUIZ_CHEFE); await recado(comissao, "Finais prontas para o sorteio: Força A, Força B, Força C.");

  // A internet do parque cai aqui. As finais, os acordos e o botão de pânico dependem só do Hub.
  const recebidos = () => consultar("nuvem", "select count(*) as total from julgamentos")[0].total; await esperar(() => recebidos() === 15, "a nuvem receber a classificatória"); await ambiente.derrubar("nuvem");

  // Força A: as duas finalistas combinam a divisão antes de laçar.
  async function rachar(escopo, valor, parcelas, foto) {
    await escopo.getByLabel("Valor total a dividir").fill(valor); const regiao = escopo.getByRole("region", { name: "Acordo de racha" });
    for (const parcela of parcelas) await regiao.getByRole("cell", { name: parcela, exact: true }).first().waitFor();
    await regiao.getByLabel(/Todas as finalistas aceitaram/).check(); await capturar(escopo, foto);
    await assinar(regiao, "Assinar o acordo", "Acordo entre as finalistas, feito na cancha", PINS.DIRETOR); await recado(escopo, "acordo assinado");
  }
  await provaEm(direcao).getByRole("button", { name: `Acordo de racha: ${PROVA}, Final da Força A` }).click(); await rachar(direcao, "100,01", ["R$ 50,01", "R$ 50,00"], "4-racha-forca-a");

  // Força B: três equipes; no meio da rodada, o narrador tira a cópia de emergência.
  const sortearFinal = async (forca, total) => { await finalEm(direcao, forca).getByRole("button", { name: `Sortear a ordem de ${PROVA}` }).click(); await direcao.getByRole("button", { name: "Sortear agora" }).click(); await recado(direcao, `ordem sorteada com ${total} equipes`); };
  await sortearFinal("B", 3); const [b1, b2] = [await jogar(P, P), await jogar(P, P)], naBrete = await chamar(); assert.deepEqual([b1, b2, naBrete].map(({ inscricao_id }) => inscricao_id).sort(), doisB.map(({ inscricao_id }) => inscricao_id).sort());
  await cabine.goto(`${origemWeb}/narrador/${C1}?rodeio=${RODEIO}`); await entrar(cabine, PINS.NARRADOR, /^Abrir cockpit$/, "PIN do narrador"); await cabine.getByRole("region", { name: "Na brete" }).getByText(naBrete.codigo, { exact: false }).first().waitFor(); await capturar(cabine, "5-narrador-sem-internet");
  const baixar = async (pagina, nome) => { const [arquivo] = await Promise.all([pagina.waitForEvent("download"), pagina.getByRole("button", { name: nome, exact: true }).click()]); return { nome: arquivo.suggestedFilename(), bytes: await readFile(await arquivo.path()) }; };
  const planilha = bytes => { const [titulos, ...linhas] = bytes.toString("utf8").replace(/^\uFEFF/, "").trimEnd().split("\r\n").map(texto => texto.split(";").map(celula => celula.replace(/^"|"$/g, ""))); return linhas.map(celulas => Object.fromEntries(titulos.map((titulo, indice) => [titulo, celulas[indice]]))); };
  const CPFS = [1, 2, 3, 4, 5, 11, 12, 13, 14, 20].map(cpfDe), semCpf = (texto, onde) => { for (const cpf of CPFS) assert.ok(!texto.includes(cpf), `CPF em ${onde}`); };
  const pdf = await baixar(cabine, "PÂNICO: PDF"); assert.match(pdf.nome, /^contingencia-[a-z0-9-]+z\.pdf$/); assert.equal(pdf.bytes.subarray(0, 5).toString(), "%PDF-"); assert.ok(pdf.bytes.length > 1000);
  const emergencia = await baixar(cabine, "PÂNICO: CSV"); assert.match(emergencia.nome, /^contingencia-[a-z0-9-]+z\.csv$/); semCpf(emergencia.bytes.toString("utf8"), "cópia de emergência");
  // A cópia precisa bastar para seguir no papel: quem já laçou, com que resultado, e quem está na brete.
  const copia = planilha(emergencia.bytes); assert.ok(copia.every(item => item.Modalidade === PROVA && item.Fase === "Final por força" && item["Força"] === "B" && item["Situação da volta"] === "Em andamento"));
  assert.deepEqual(copia.map(item => [item["Posição"], item["Inscrição"], item["Situação na fila"], item["Na brete"], item.Tentativa, item.Resultado, item["Positivas da equipe"]]), [
    ["1", b1.codigo, "Concluído", "Não", "1", "Positiva", "2"], ["1", b1.codigo, "Concluído", "Não", "2", "Positiva", "2"], ["2", b2.codigo, "Concluído", "Não", "1", "Positiva", "2"], ["2", b2.codigo, "Concluído", "Não", "2", "Positiva", "2"], ["3", naBrete.codigo, "Na brete", "Sim", "", "", "0"]]);

  // Terminada a rodada, quem errou sai e as duas que acertaram dividem. O acordo parte da tela de conferência.
  await jogar(N, N); await finalEm(direcao, "B").getByRole("button", { name: /^Conferir/ }).click(); await direcao.getByRole("button", { name: "As equipes querem rachar o prêmio…" }).click();
  await direcao.getByRole("heading", { name: "2 equipes no acordo" }).waitFor(); assert.equal(await direcao.getByRole("region", { name: "Acordo de racha" }).getByText(naBrete.codigo).count(), 0); await rachar(direcao, "80", ["R$ 40,00"], "6-racha-forca-b");

  // Força C: disputada até o fim, com campeã homologada por PIN e premiação assinada.
  await sortearFinal("C", 2); const campea = await jogar(P, P), vice = await jogar(N, P); assert.deepEqual([campea, vice].map(({ inscricao_id }) => inscricao_id).sort(), doisC.map(({ inscricao_id }) => inscricao_id).sort());
  await finalEm(comissao, "C").getByRole("button", { name: /^Conferir/ }).click(); await homologar.getByText("Campeã:", { exact: false }).getByText(campea.codigo, { exact: false }).waitFor(); await homologar.getByLabel("Conferi os resultados desta volta").check(); await capturar(comissao, "7-campea-forca-c");
  await assinar(homologar, "Homologar a volta", "Final conferida pela comissão", PINS.JUIZ_CHEFE); await recado(comissao, `Campeã: ${campea.codigo}`);
  await finalEm(comissao, "C").getByRole("button", { name: /^Assinar a premiação/ }).click(); const premiacao = comissao.getByRole("region", { name: "Premiação" });
  for (const [equipe, lugar, valor] of [[campea, "1", "60"], [vice, "2", "20"]]) { await premiacao.getByLabel(`Colocação de ${equipe.codigo}`).selectOption(lugar); await premiacao.getByLabel(`Prêmio de ${equipe.codigo} em reais`).fill(valor); }
  await assinar(premiacao, "Assinar a premiação", "Premiação conferida com a tesouraria", PINS.JUIZ_CHEFE); await recado(comissao, "premiação assinada para 2 equipes");

  // Cada decisão tem PIN, motivo e autor certos, e todo prêmio saiu para a equipe certa.
  const equipes = lista => lista.map(({ codigo }) => codigo).sort(), premios = consultar("hub", "select p.id, i.codigo_formacao as codigo, p.valor_premio_centavos as valor, p.colocacao, p.por_acordo_racha as racha, p.forca from premiacoes_homologadas p join inscricoes i on i.id = p.inscricao_id order by p.forca, p.valor_premio_centavos desc");
  assert.deepEqual(premios.map(({ forca, valor, colocacao, racha }) => [forca, valor, colocacao, racha]), [["A", 5001, 1, 1], ["A", 5000, 1, 1], ["B", 4000, 1, 1], ["B", 4000, 1, 1], ["C", 6000, 1, 0], ["C", 2000, 2, 0]]);
  assert.deepEqual(["A", "B"].map(forca => equipes(premios.filter(item => item.forca === forca))), [equipes([a1, a2]), equipes([b1, b2])]); assert.deepEqual(premios.slice(4).map(({ codigo }) => codigo), [campea.codigo, vice.codigo]);
  assert.deepEqual(consultar("hub", "select fase, status, count(*) as total from voltas_baterias where modalidade_id = ? group by fase, status order by fase", INDIVIDUAL), [{ fase: "CLASSIFICATORIA", status: "HOMOLOGADA", total: 1 }, { fase: "FORCA_FINAL", status: "HOMOLOGADA", total: 3 }]);
  assert.deepEqual(consultar("hub", "select a.acao, u.role as papel, a.motivo from audit_logs a join usuarios u on u.id = a.usuario_id where a.pin_verificado = 1 order by a.created_at").map(Object.values), [
    ["REVISAR_JULGAMENTO", "JUIZ_CHEFE", "Bandeira confirmou a armada no vídeo"], ["HOMOLOGAR_VOLTA", "JUIZ_CHEFE", "Resultados conferidos pela comissão"], ["ACORDO_RACHA", "DIRETOR_CAMPEIRO", "Acordo entre as finalistas, feito na cancha"],
    ["ACORDO_RACHA", "DIRETOR_CAMPEIRO", "Acordo entre as finalistas, feito na cancha"], ["HOMOLOGAR_VOLTA", "JUIZ_CHEFE", "Final conferida pela comissão"], ["HOMOLOGAR_PREMIACAO", "JUIZ_CHEFE", "Premiação conferida com a tesouraria"]]);

  // A internet volta e a nuvem recebe tudo o que foi decidido sem ela.
  assert.equal(consultar("hub", "select count(*) as total from local_event_store where sync_status != 'SENT'")[0].total > 0, true); await ambiente.subirNuvem();
  await esperar(() => consultar("hub", "select count(*) as total from local_event_store where sync_status != 'SENT'")[0].total === 0, "o Hub enviar o que decidiu sem internet", 90_000);
  for (const tabela of ["julgamentos", "homologacao_pin", "premiacoes_homologadas", "voltas_baterias"]) assert.deepEqual(...["hub", "nuvem"].map(banco => consultar(banco, `select * from ${tabela} order by id`)), `${tabela} diferente entre Hub e nuvem`);

  // Caixa: paga os seis prêmios, dois deles por Pix, e fecha o turno.
  let gaveta = TROCO + 2 * BALCAO; for (const [indice, { id, valor }] of premios.entries()) { const metodo = indice < 2 ? "PIX" : "DINHEIRO"; if (metodo === "DINHEIRO") gaveta -= valor; await noHub(`/rodeios/${RODEIO}/premiacoes/${id}/pagar`, { token: secretaria, dados: { client_mutation_id: v7(), device_id: "balcao-e2e", sessao_caixa_id: caixa, metodo } }); }
  await noHub(`/financeiro/caixa/${caixa}/fechar`, { token: secretaria, dados: { client_mutation_id: v7(), device_id: "balcao-e2e", saldo_declarado_centavos: gaveta } });

  // Fechamento: o que a plataforma já reteve nas vendas online abate o piso. A compra estornada e a que ninguém pagou não abatem nada.
  // Neste cadastro as taxas são somadas ao preço e pagas por quem se inscreve (SPEC 6.3): a entidade recebe o preço cheio.
  const cobrado = ONLINE + SPLIT + PROVEDOR, pagos = premios.reduce((soma, { valor }) => soma + valor, 0), complemento = PISO - 3 * SPLIT, realizado = 3 * ONLINE + 4 * BALCAO - pagos; assert.deepEqual([pagos, complemento, realizado], [26_001, 38_800, 51_999]);
  const esperado = {
    "Resultado do rodeio": { "Entrou menos o que já saiu": realizado, "Prêmios a pagar": 0, "Complemento do piso": -complemento, "A devolver": 0, "Saldo previsto": realizado - complemento },
    "Vendas online": { "Recebido (4)": 4 * cobrado, "Taxas do provedor": -4 * PROVEDOR, "Taxa da plataforma": -4 * SPLIT, "Estornado (1)": -ONLINE, "Líquido": 3 * ONLINE },
    "Secretaria (4)": { Dinheiro: 2 * BALCAO, Pix: BALCAO, "Cartão de crédito": 0, "Cartão de débito": BALCAO, Total: 4 * BALCAO },
    "Prêmios": { Assinados: pagos, Pagos: pagos, "A pagar": 0 }, "Piso da plataforma": { "Mínimo contratado": PISO, "Já retido nas vendas online": 3 * SPLIT, Complemento: complemento },
  };
  async function conferirFechamento(pagina, onde) {
    let lido; await esperar(async () => { const linhas = await pagina.locator("section.bloco").evaluateAll(blocos => blocos.map(bloco => [bloco.querySelector("h3")?.textContent ?? "", [...bloco.querySelectorAll("tr")].map(tr => [tr.querySelector("th")?.textContent ?? "", tr.querySelector("td")?.textContent ?? ""])])); lido = Object.fromEntries(linhas.filter(([titulo]) => titulo in esperado).map(([titulo, itens]) => [titulo, Object.fromEntries(itens.map(([nome, valor]) => [nome, centavos(valor)]))])); return "Secretaria (4)" in lido && lido["Prêmios"]?.["A pagar"] === 0; }, `o fechamento aparecer em ${onde}`, 40_000);
    assert.deepEqual(lido, esperado, `fechamento em ${onde}`);
  }
  await direcao.getByRole("button", { name: "Sair" }).click(); await entrar(direcao, PINS.PATRAO, /^(Abrir o painel|Continuar)$/, "Seu PIN"); const areas = direcao.getByRole("navigation", { name: "Áreas do painel" });
  await areas.getByRole("button", { name: "Fechamento" }).click(); await direcao.getByText("Retrato deste Hub.", { exact: false }).waitFor(); await conferirFechamento(direcao, "Hub"); await capturar(direcao, "8-fechamento-hub"); await semRolagemLateral(direcao, "fechamento");

  await areas.getByRole("button", { name: "Encerrar" }).click(); const encerramento = direcao.getByRole("region", { name: "Encerrar o rodeio" }); await encerramento.getByLabel(/quero encerrar o rodeio/i).check(); await capturar(direcao, "9-encerrar");
  await assinar(encerramento, "Encerrar o rodeio", "Provas concluídas e prêmios pagos"); await recado(direcao, "Rodeio encerrado."); await esperar(() => consultar("nuvem", "select status from rodeios where id = ?", RODEIO)[0].status === "ENCERRADO", "a nuvem receber o encerramento");

  // O fechamento que vale é o da nuvem: mesmos números, agora definitivos.
  const escritorio = await novaMesa(); await escritorio.goto(`${origemWeb}/painel/cadastro?rodeio=${RODEIO}&area=fechamento`); await escritorio.getByLabel("E-mail").fill("patrao@sentinela.com.br"); await entrar(escritorio, "campeira123", /^Entrar$/, "Senha", `${origemNuvem}/api/v1/auth/login`);
  await escritorio.getByText("Fechado", { exact: true }).first().waitFor(); await conferirFechamento(escritorio, "nuvem"); await capturar(escritorio, "10-fechamento-nuvem"); await semRolagemLateral(escritorio, "fechamento da nuvem");
  const extrato = await baixar(escritorio, "Baixar CSV para planilha"); semCpf(extrato.bytes.toString("utf8"), "planilha do fechamento"); const lancamentos = planilha(extrato.bytes); assert.equal(lancamentos.length, 4 + 1 + 4 + 6);
  assert.equal(lancamentos.reduce((soma, item) => soma + centavos(item["Efeito no saldo"]), 0), realizado); assert.equal((await baixar(escritorio, "Baixar PDF")).bytes.subarray(0, 5).toString(), "%PDF-");
  assert.deepEqual(ambiente.errosPagina, []);
  console.log("Decisões da comissão: revisão com PIN, forças A, B e C, dois acordos de racha, campeã, botão de pânico sem internet e fechamento com piso abatido, igual no Hub e na nuvem.");
} catch (erro) { await ambiente.falhou(); throw erro; } finally { await ambiente.fechar(); }
