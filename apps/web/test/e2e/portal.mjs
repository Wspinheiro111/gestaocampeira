import assert from "node:assert/strict";
import { v7 } from "uuid";
import { C1, DUELO, DUPLA, INDIVIDUAL, PINS, PRIVADOS, RODEIO, SLUG, montarAmbiente } from "./ambiente.mjs";

// Página pública do rodeio com nuvem, Hub e web reais: inscrição, Pix de demonstração, menor de idade, resposta perdida, placar e recompra.
const ANA = "52998224725", BENTO = "11144477735", ROSA = "39053344705", CLARA = "86288366757", DAVI = "15350946056";
const ambiente = await montarAmbiente("portal", { preparar: db => {
  // Nome protegido: em público só pode aparecer o primeiro nome com as iniciais.
  db.prepare("update competidores set nome = 'Protegido Sobrenome Completo', apelido_cancha = null, mascarar_nome_publico = 1 where id in (select m.competidor_id from inscricao_membros m join inscricoes i on i.id = m.inscricao_id where i.modalidade_id = ? and i.codigo_formacao = (select min(codigo_formacao) from inscricoes where modalidade_id = ?))").run(DUELO, DUELO);
  for (const { id } of db.prepare("select id from inscricoes where modalidade_id = ? order by codigo_formacao limit 3").all(DUELO)) db.prepare("update inscricoes set status_pagamento = 'PAGO' where id = ?").run(id);
  db.prepare("update modalidades set intervalo_minimo_descanso = 0 where id = ?").run(DUELO);
} });
try {
  const { origemNuvem, origemWeb, consultar, alterar, capturar, semRolagemLateral, esperar, noHub } = ambiente;
  const celular = await ambiente.novoAparelho({ permissions: ["clipboard-read", "clipboard-write"] }), recebido = [], pagina = await celular.newPage();
  pagina.on("response", resposta => { if (resposta.url().startsWith(origemNuvem) && resposta.status() < 300 && resposta.status() !== 204) recebido.push(resposta.text().catch(() => "")); });
  const endereco = `${origemWeb}/r/${SLUG}`, botao = nome => pagina.getByRole("button", { name: nome }), marcar = nome => pagina.getByRole("radio", { name: nome }).check();
  const total = (sql, ...valores) => consultar("nuvem", `select count(*) as total from ${sql}`, ...valores)[0].total;

  // Endereço errado não quebra a página; o certo leva o nome do rodeio no título, para o link mandado no celular.
  await pagina.goto(`${origemWeb}/r/nao-existe`); await pagina.getByRole("heading", { name: "Rodeio não encontrado" }).waitFor();
  await pagina.goto(endereco); await pagina.getByRole("heading", { name: "38º Rodeio Crioulo Internacional de Santo Ângelo", level: 1 }).waitFor();
  assert.equal(await pagina.title(), "38º Rodeio Crioulo Internacional de Santo Ângelo");
  await capturar(pagina, "1-provas"); await semRolagemLateral(pagina, "provas");
  await pagina.getByRole("link", { name: "Placar" }).click(); await pagina.getByRole("heading", { name: "As provas ainda não começaram" }).waitFor(); await capturar(pagina, "2-placar-antes");
  await pagina.goBack(); await pagina.getByRole("heading", { name: "Inscreva a equipe" }).waitFor();

  // Dupla: o que falta aparece de uma vez; o CTG é achado sem acento; o Pix já vem marcado.
  await marcar(/Laço Dupla/); await pagina.getByRole("group", { name: "Laçador 1" }).waitFor();
  assert.equal(await pagina.getByRole("radio", { name: /^Pix/ }).isChecked(), true);
  await botao(/Gerar Pix/).click(); await pagina.getByRole("alert").getByText("Laçador 1: informe o CPF.").waitFor(); await capturar(pagina, "3-faltas");
  const lacador = numero => pagina.getByRole("group", { name: `Laçador ${numero}` });
  const preencher = async (grupo, cpf, nome, nascimento) => { await grupo.getByLabel("CPF", { exact: true }).fill(cpf); await grupo.getByLabel("Nome completo").fill(nome); await grupo.getByLabel("Data de nascimento").fill(nascimento); };
  await preencher(lacador(1), ANA, "Ana Prates Teste", "10051990"); await preencher(lacador(2), BENTO, "Bento Dorneles Teste", "20111988");
  assert.equal(await lacador(1).getByLabel("Data de nascimento").inputValue(), "10/05/1990");
  await pagina.getByLabel("CTG ou piquete que a equipe representa (opcional)").fill("rincao missoes"); await botao(/CTG Rincão das Missões/).click();
  await pagina.getByRole("group", { name: "Quem paga" }).getByRole("radio", { name: "Bento Dorneles Teste" }).check();
  await pagina.getByLabel("Li e aceito o termo de inscrição").check(); await pagina.getByLabel(/não há reembolso/).check();
  await capturar(pagina, "4-dupla-pronta"); await semRolagemLateral(pagina, "formulário da dupla");

  // A resposta se perde depois que a nuvem já gravou: o mesmo pedido volta sozinho e a equipe não é inscrita duas vezes.
  const enviados = [];
  await celular.route(`${origemNuvem}/api/v1/publico/rodeios/${SLUG}/checkout`, async rota => {
    if (rota.request().method() !== "POST") return rota.continue();
    enviados.push(rota.request().postDataJSON());
    if (enviados.length === 1) { await rota.fetch(); await rota.abort("failed"); } else await rota.continue();
  });
  const antes = total("inscricoes");
  await botao(/Gerar Pix/).click(); await pagina.getByRole("heading", { name: "Falta pagar" }).waitFor();
  assert.equal(enviados.length, 2); assert.deepEqual(enviados[0], enviados[1]); assert.equal(total("inscricoes"), antes + 1);
  assert.equal(enviados[0].pagador.cpf, BENTO); assert.equal(enviados[0].entidade_representada_id, consultar("nuvem", "select id from entidades_tradicionalistas where nome = 'CTG Rincão das Missões'")[0].id);
  const inscricaoDupla = new URL(pagina.url()).searchParams.get("inscricao"), codigoPix = await pagina.getByLabel("Pix copia e cola").inputValue();
  assert.match(codigoPix, /^DEMONSTRACAO-SEM-VALOR-/); await pagina.getByText("Demonstração: esta cobrança não tem valor. Não pague.").waitFor();
  await botao("Copiar código Pix").click(); await pagina.getByText("Código copiado.", { exact: false }).waitFor();
  assert.equal(await pagina.evaluate(() => navigator.clipboard.readText()), codigoPix);
  await capturar(pagina, "5-pix"); await semRolagemLateral(pagina, "Pix");
  // F5 volta para a mesma cobrança; ela só vira "inscrita" quando o provedor avisa.
  await pagina.reload(); await pagina.getByRole("heading", { name: "Falta pagar" }).waitFor();
  await ambiente.avisarPagamento(inscricaoDupla); await pagina.getByRole("heading", { name: "Equipe inscrita" }).waitFor(); await capturar(pagina, "6-paga");
  assert.equal(await pagina.getByLabel("Pix copia e cola").count(), 0);
  assert.deepEqual(await pagina.evaluate(() => Object.values(localStorage).join("").match(/\d{11}|Prates|Dorneles/g)), null, "dado pessoal guardado no aparelho");

  // Criança na Vaca Parada: só segue com o responsável, e a cobrança sai no nome dele.
  await botao("Fazer outra inscrição").click(); await pagina.getByRole("region", { name: "Inscrições feitas neste aparelho" }).getByRole("link").waitFor();
  await marcar(/Vaca Parada/); const crianca = pagina.getByRole("group", { name: "Laçador", exact: true });
  await preencher(crianca, CLARA, "Clara Prates Teste", "15032019"); await crianca.getByRole("group", { name: "Responsável legal (LGPD)" }).waitFor();
  await crianca.getByLabel("Nome do responsável").fill("Rosa Prates Teste"); await crianca.getByLabel("CPF do responsável").fill(ROSA);
  await pagina.getByLabel("Li e aceito o termo de inscrição").check(); await pagina.getByLabel(/não há reembolso/).check();
  await botao(/Gerar Pix/).click(); await pagina.getByRole("alert").getByText("marque a autorização do responsável legal", { exact: false }).waitFor();
  await crianca.getByLabel("Sou o responsável legal, li e autorizo").check(); await crianca.getByLabel(/mostrar só o primeiro nome/).check();
  await capturar(pagina, "7-vaca-parada"); await semRolagemLateral(pagina, "Vaca Parada");
  await botao(/Gerar Pix/).click(); await pagina.getByRole("heading", { name: "Falta pagar" }).waitFor();
  assert.equal(enviados.at(-1).pagador.cpf, ROSA); assert.equal(enviados.at(-1).membros[0].consentimento.mascarar_nome_publico, 1);
  assert.equal(consultar("nuvem", "select mascarar_nome_publico as m from competidores where cpf = ?", CLARA)[0].m, 1);

  // Trava D-5: perto do rodeio o cartão some da escolha com o motivo, e o Pix continua.
  await botao("Fazer outra inscrição").click(); await marcar(/Tiro de Laço Individual/);
  const cartao = pagina.getByRole("radio", { name: /^Cartão de crédito/ }); assert.equal(await cartao.isEnabled(), true); await cartao.check(); await botao(/no cartão/).waitFor();
  const [{ data_inicio: inicioOriginal }] = consultar("nuvem", "select data_inicio from rodeios where id = ?", RODEIO), perto = new Date(Date.now() + 3 * 86_400_000).toISOString().slice(0, 10);
  alterar("nuvem", db => db.prepare("update rodeios set data_inicio = ? where id = ?").run(perto, RODEIO));
  await preencher(pagina.getByRole("group", { name: "Laçador", exact: true }), DAVI, "Davi Antunes Teste", "01021985");
  await pagina.getByLabel("Li e aceito o termo de inscrição").check(); await pagina.getByLabel(/não há reembolso/).check();
  // Página aberta antes da trava: o serviço recusa, a tela relê o rodeio e o cartão sai da escolha.
  await botao(/no cartão/).click(); await pagina.getByRole("alert").getByText("Utilize Pix", { exact: false }).waitFor();
  await esperar(() => cartao.isDisabled(), "cartão bloqueado na tela"); assert.equal(await pagina.getByRole("radio", { name: /^Pix/ }).isChecked(), true); await capturar(pagina, "8-trava-cartao");
  await botao(/Gerar Pix/).click(); await pagina.getByRole("heading", { name: "Falta pagar" }).waitFor();
  assert.equal(total("inscricoes i join inscricao_membros m on m.inscricao_id = i.id join competidores c on c.id = m.competidor_id where c.cpf = ? and i.modalidade_id = ?", DAVI, INDIVIDUAL), 1);
  // O Pix feito dentro da trava é aprovado normalmente, e o dinheiro entra na hora, com o termo aceito guardado.
  const inscricaoPerto = new URL(pagina.url()).searchParams.get("inscricao"); await ambiente.avisarPagamento(inscricaoPerto); await pagina.getByRole("heading", { name: "Equipe inscrita" }).waitFor();
  const [pagaPerto] = consultar("nuvem", "select i.status_pagamento as situacao, i.termo_aceite_em as aceite, i.termo_aceite_ip as ip, t.metodo, t.status from inscricoes i join transacoes_financeiras t on t.inscricao_id = i.id where i.id = ?", inscricaoPerto);
  assert.deepEqual([pagaPerto.situacao, pagaPerto.metodo, pagaPerto.status, Boolean(pagaPerto.aceite && pagaPerto.ip)], ["PAGO", "PIX", "PAGO", true]);
  alterar("nuvem", db => db.prepare("update rodeios set data_inicio = ? where id = ?").run(inicioOriginal, RODEIO));

  // Rodeio correndo: a página abre no placar e mostra o que o Hub do parque enviou.
  await ambiente.iniciarRodeio();
  const diretor = await ambiente.entrarNoHub(PINS.DIRETOR), juiz = await ambiente.entrarNoHub(PINS.JUIZ);
  await pagina.goto(endereco); await pagina.getByRole("heading", { name: "As provas ainda não começaram" }).waitFor();
  await noHub(`/modalidades/${DUELO}/voltas/gerar-ordem`, { token: diretor, dados: { client_mutation_id: v7(), cancha_id: C1, device_id: "direcao-e2e" } });
  const ordem = () => consultar("hub", "select o.inscricao_id, o.volta_id, o.competidor_atual_id, o.status, i.codigo_formacao as codigo from ordem_chamada o join inscricoes i on i.id = o.inscricao_id where i.modalidade_id = ? order by o.posicao", DUELO);
  // Quando uma equipe termina, a seguinte já entra na brete.
  const chamar = async () => { const naBrete = ordem().find(({ status }) => status === "NA_BRETE"); if (naBrete) return naBrete; const alvo = ordem().find(({ status }) => status === "AGUARDANDO"); await noHub(`/canchas/${C1}/chamar-proximo`, { token: diretor, dados: { client_mutation_id: v7(), device_id: "narrador-e2e", esperada: { volta_id: alvo.volta_id, inscricao_id: alvo.inscricao_id } } }); return ordem().find(({ inscricao_id }) => inscricao_id === alvo.inscricao_id); };
  const lancar = ({ volta_id, inscricao_id, competidor_atual_id }, resultado_binario) => noHub(`/canchas/${C1}/julgamentos`, { token: juiz, dados: { client_mutation_id: v7(), volta_id, inscricao_id, competidor_id: competidor_atual_id, numero_tentativa: 1, resultado_binario, device_id: "tablet-e2e", occurred_at: new Date().toISOString() } });
  const caiu = await chamar(); await lancar(caiu, "NEGATIVA"); const segunda = await chamar();
  const cancha = pagina.getByRole("region", { name: "Cancha Principal" });
  await cancha.getByRole("group", { name: "Na brete" }).getByText(segunda.codigo).waitFor({ timeout: 45_000 });
  await cancha.getByText("Parcial. O resultado só vale depois da homologação da Comissão Julgadora.").waitFor(); await pagina.getByText("Última atualização enviada pelo parque", { exact: false }).waitFor();
  await capturar(pagina, "9-placar"); await semRolagemLateral(pagina, "placar");

  // Queda da nuvem: os números continuam na tela com o aviso de que podem estar velhos, e voltam sozinhos.
  await ambiente.derrubar("nuvem"); await pagina.getByRole("alert").getByText("Sem conexão.", { exact: false }).waitFor({ timeout: 90_000 }); await capturar(pagina, "10-placar-sem-conexao");
  await ambiente.subirNuvem(); await pagina.getByRole("alert").getByText("Sem conexão.", { exact: false }).waitFor({ state: "detached", timeout: 45_000 });

  // Recompra: quem caiu recebe só o código para pagar no balcão. CPF de fora da equipe não descobre nada.
  await pagina.getByRole("link", { name: "Inscrição" }).click(); await pagina.getByRole("heading", { name: "O rodeio já começou" }).waitFor();
  assert.equal(await pagina.getByRole("heading", { name: "Inscreva a equipe" }).count(), 0);
  const recompra = pagina.getByRole("form", { name: "Recompra" }), [{ cpf: cpfDoCaido }] = consultar("nuvem", "select c.cpf from competidores c where c.id = ?", caiu.competidor_atual_id);
  await recompra.getByLabel("Código da inscrição").fill(caiu.codigo.toLowerCase().replace("-", " ")); await recompra.getByLabel("CPF de um laçador da equipe").fill(ANA); await recompra.getByLabel("Li e aceito o termo de inscrição").check();
  await capturar(pagina, "11-recompra"); await recompra.getByRole("button", { name: "Gerar código da recompra" }).click();
  await recompra.getByRole("alert").getByText("Não encontramos essa inscrição", { exact: false }).waitFor();
  await recompra.getByLabel("CPF de um laçador da equipe").fill(cpfDoCaido); await recompra.getByRole("button", { name: "Gerar código da recompra" }).click();
  const gigante = pagina.getByRole("region", { name: "Código para a secretaria" }); await gigante.waitFor(); await capturar(pagina, "12-codigo-recompra"); await semRolagemLateral(pagina, "código da recompra");
  const [{ codigo_curto: codigoCurto }] = consultar("nuvem", "select codigo_curto from pre_inscricoes_fila where inscricao_origem_id = ?", caiu.inscricao_id);
  await gigante.getByText(codigoCurto, { exact: true }).waitFor();

  // Computador: mesma página, sem sobra lateral.
  const computador = await (await ambiente.novoAparelho({ viewport: { width: 1280, height: 900 } })).newPage();
  await computador.goto(`${endereco}?aba=placar`); await computador.getByRole("region", { name: "Cancha Principal" }).waitFor(); await capturar(computador, "13-placar-computador"); await semRolagemLateral(computador, "computador");

  // Cenário 12: nada do que o navegador recebeu tem campo ou valor pessoal, nem o nome inteiro de quem pediu proteção.
  const textos = await Promise.all(recebido), segredos = consultar("nuvem", "select cpf, telefone_whatsapp as telefone, data_nascimento as nascimento from competidores").flatMap(item => [item.cpf, item.telefone, item.nascimento]).filter(Boolean);
  assert.ok(textos.length > 10 && segredos.length > 30);
  for (const texto of textos) {
    for (const campo of PRIVADOS) assert.ok(!texto.includes(`"${campo}"`), `campo ${campo} em página pública`);
    assert.ok(!segredos.some(valor => texto.includes(valor)), "dado pessoal em página pública"); assert.ok(!texto.includes("Protegido Sobrenome Completo"), "nome protegido em página pública");
  }
  assert.ok(total("inscricoes where modalidade_id = ?", DUPLA) > 0); assert.deepEqual(ambiente.errosPagina, []);
  console.log(`Portal: dupla paga por Pix de demonstração, menor com responsável, resposta perdida sem repetir inscrição, trava do cartão, placar vindo do Hub, queda e recompra conferidos; ${textos.length} respostas sem dado pessoal.`);
} catch (erro) { await ambiente.falhou(); throw erro; } finally { await ambiente.fechar(); }
