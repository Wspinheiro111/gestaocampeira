import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { docker, DOMINIO, montarServidor, ORIGEM, VIZINHO } from "./servidor-nuvem.mjs";

// A nuvem instalada num servidor que já tem dono: um Traefik nas portas 80 e 443 e outro sistema no ar atrás dele. Ela entra ao lado, e o vizinho não sente nada.
const DONA = "dona@campeira.test", hora = () => new Date().toISOString().slice(11, 19), etapa = texto => { console.log(`${hora()} ${texto}`); }, dormir = ms => new Promise(pronto => setTimeout(pronto, ms));
const servidor = await montarServidor({ vizinho: true }), sondas = [];
try {
  const { nuvem, api, pedir, enviarCodigo, configuracao, dados, servico, ocupantes, CASA, AQUI } = servidor;
  const certo = ({ codigo, saida }, ...trechos) => { assert.equal(codigo, 0, saida); for (const trecho of trechos) assert.ok(saida.includes(trecho), `faltou "${trecho}" em:\n${saida}`); return saida; };
  const recusado = ({ codigo, saida }, ...trechos) => { assert.notEqual(codigo, 0, saida); for (const trecho of trechos) assert.ok(saida.includes(trecho), `faltou "${trecho}" em:\n${saida}`); return saida; };
  /** Pergunta sem parar e guarda cada resposta. Ninguém escolhe a hora em que um laçador aperta o botão. */
  const sondar = endereco => {
    const vistas = [], sonda = { ligada: true }, correndo = (async () => { while (sonda.ligada) { const comeco = Date.now(); vistas.push({ comeco, ...await pedir(endereco, { prazo: 30_000 }).then(({ status, texto, headers }) => ({ status, texto, headers }), erro => ({ status: 0, texto: erro.message, headers: {} })), quando: Date.now() }); await dormir(50); } })();
    const parar = async () => { sonda.ligada = false; await correndo; return vistas; }; sondas.push(parar); return parar;
  };
  /** O que o Docker sabe de um contêiner que não foi tocado: o mesmo, ligado desde a mesma hora. */
  const retrato = id => docker("inspect", "-f", "{{.Id}} {{.State.StartedAt}} {{.RestartCount}} {{json .Config.Labels}} {{json .HostConfig}}", id);

  etapa("O servidor já tem dono.");
  for (let vez = 0; ; vez++) { const { status, texto } = await pedir(`https://${VIZINHO}/`).catch(() => ({ status: 0 })); if (status === 200) { assert.equal(texto, "sou o vizinho"); break; } assert.ok(vez < 120, "o vizinho não entrou no ar"); await dormir(500); }
  const ocupado = await Promise.all([ocupantes.sistema, ocupantes.traefik].map(retrato)), vizinhoAtende = sondar(`https://${VIZINHO}/`);

  etapa("Instalar sem dizer nada para na conferência, e não deixa nada para trás.");
  recusado(await nuvem(["instalar", "--dominio", DOMINIO, "--email", DONA]), "A porta 80 deste servidor já está em uso", `Elas são do Traefik (${ocupantes.traefik})`, "--entrada traefik");
  assert.equal((await docker("ps", "-aq", "--filter", "label=com.docker.compose.project=campeira-nuvem")).trim(), ""); assert.ok(!existsSync("/usr/local/bin/nuvem")); assert.ok(!existsSync(join(servidor.pasta, "etc/nuvem.env")));
  recusado(await nuvem(["instalar", "--dominio", DOMINIO, "--email", DONA, "--entrada", "outra"]), "Responda --entrada traefik ou --entrada propria.");

  etapa("Instalando ao lado.");
  const comeco = Date.now(); certo(await nuvem(["instalar", "--dominio", DOMINIO, "--email", DONA, "--entrada", "traefik"]), "> Ligando pela primeira vez", `No ar: ${ORIGEM}`); etapa(`Instalada em ${Math.round((Date.now() - comeco) / 1000)} segundos.`);
  assert.equal((await configuracao()).ENTRADA, "traefik"); for (const nome of ["entrada", "espera", "api", "telas", "vigia"]) assert.equal((await docker("inspect", "-f", "{{json .HostConfig.PortBindings}}", await servico(nome))).trim(), "{}", `${nome} abriu porta`);
  // O certificado é conferido em cada pedido. Quem o tirou foi o Traefik, e a página continua exigindo endereço seguro.
  const acesso = await pedir(`${ORIGEM}/acesso`); assert.equal(acesso.status, 200); assert.match(acesso.headers["strict-transport-security"], /max-age=\d+/); assert.equal(acesso.headers.server, undefined);
  const desviado = await servidor.rodar("curl", ["-sS", "-o", "/dev/null", "-w", "%{http_code} %{redirect_url}", "--noproxy", "*", "--resolve", `${DOMINIO}:80:127.0.0.1`, `http://${DOMINIO}/r/rodeio`]); assert.match(desviado, new RegExp(`^30[1278] ${ORIGEM}/r/rodeio$`));
  // O telão e a transmissão recebem por uma ligação que fica aberta, e ela também atravessa as duas portas.
  const aberta = await servidor.rodar("bash", ["-c", 'curl -sS -o /dev/null -w "%{http_code}" --http1.1 -m 3 --noproxy "*" --cacert "$1" --resolve "$2:443:$3" -H "Connection: Upgrade" -H "Upgrade: websocket" -H "Sec-WebSocket-Version: 13" -H "Sec-WebSocket-Key: Y2FtcGVpcmEtdGVzdGUtMQ==" "https://$2/socket.io/?EIO=4&transport=websocket" 2> /dev/null || true', "ligar", join(servidor.internet, "autoridades.pem"), DOMINIO, AQUI]); assert.equal(aberta, "101");
  assert.match(certo(await nuvem(["acesso", "Dona da Campeira", DONA])), /https:\/\/\S+\/acesso#\S+/); certo(await nuvem(["situacao"]), "Certo     Endereço seguro", "Certo     Sistema na internet", "Certo     Telas na internet");
  const deAntes = await servico("api"); certo(await nuvem(["instalar"]), "já é a que está no ar"); assert.equal(await servico("api"), deAntes);
  // Os registros da entrada não falam do certificado, então o comando diz onde olhar.
  const registros = await servidor.rodar("bash", ["-c", "timeout 5 nuvem registros entrada 2>&1 || true"], { env: { ...process.env, CAMPEIRA_CONFIG: join(servidor.pasta, "etc"), CAMPEIRA_DADOS: join(servidor.pasta, "var") } }); assert.ok(registros.includes(`sudo docker logs --tail 200 ${ocupantes.traefik}`), registros);

  etapa("O limite de tentativas continua sendo de cada visitante.");
  const errar = cabecalhos => api("/auth/login", { dados: { email: DONA, senha: "errada-de-proposito" }, cabecalhos }), tentativas = []; for (let vez = 1; vez <= 7; vez++) tentativas.push((await errar({ "x-forwarded-for": `203.0.113.${vez}`, "x-real-ip": `203.0.113.${vez}` })).status); assert.equal(tentativas.at(-1), 429, tentativas.join(" "));
  const deOutroLugar = await servidor.rodar("curl", ["-sS", "-o", "/dev/null", "-w", "%{http_code}", "--noproxy", "*", "--cacert", join(servidor.internet, "autoridades.pem"), "--interface", AQUI === CASA ? "127.0.0.1" : CASA, "--resolve", `${DOMINIO}:443:${CASA}`, "-H", "content-type: application/json", "-d", JSON.stringify({ email: DONA, senha: "errada-de-proposito" }), `${ORIGEM}/api/v1/auth/login`]); assert.equal(deOutroLugar, "401", "o limite de um visitante caiu sobre outro");

  // Um 404 no meio da troca seria lido pelas telas como recusa: a pessoa acharia que a inscrição não foi aceita e faria outra. E ninguém fica olhando a tela parada.
  // Sem sessão a API responde 401 quando está aberta, e essa rota não tem limite de chamadas. As telas esperam até 30 segundos por uma resposta.
  const semRecusa = async (nome, fazer) => {
    const espera = await retrato(await servico("espera")), alvos = [{ endereco: `${ORIGEM}/api/v1/plataforma/entidades`, aberto: 401 }, { endereco: `${ORIGEM}/acesso`, aberto: 200 }].map(alvo => ({ ...alvo, parar: sondar(alvo.endereco) })); await fazer(); await dormir(3_000);
    const [daApi, dasTelas] = await Promise.all(alvos.map(async ({ aberto, parar }) => {
      const vistas = await parar(), contagem = {}; for (const { status } of vistas) contagem[status] = (contagem[status] ?? 0) + 1;
      const estranhas = vistas.filter(({ status }) => ![aberto, 503].includes(status)).map(({ status, texto }) => `${status} ${texto.slice(0, 200)}`); assert.deepEqual(estranhas, [], `${nome}: ${JSON.stringify(contagem)}`);
      assert.ok(vistas.every(({ texto }) => !texto.includes("sou o vizinho")), "o vizinho respondeu pelo nosso endereço"); assert.equal(vistas.at(-1).status, aberto); const fora = vistas.filter(({ status }) => status !== aberto), esperando = vistas.find(({ status }) => status === 503); assert.ok(esperando, `${nome}: a espera não atendeu ${JSON.stringify(contagem)}`);
      return { esperando, contagem, fora: ((fora.at(-1).quando - fora[0].comeco) / 1000).toFixed(1), demora: Math.max(...vistas.map(({ quando, comeco }) => quando - comeco)) };
    })); const demora = Math.max(daApi.demora, dasTelas.demora); assert.ok(demora < 10_000, `${nome}: uma resposta levou ${demora} ms`);
    assert.match(JSON.parse(daApi.esperando.texto).erro, /tente de novo/); assert.equal(daApi.esperando.headers["retry-after"], "30"); assert.match(dasTelas.esperando.texto, /Já voltamos/); assert.equal(await retrato(await servico("espera")), espera, "a espera foi recriada");
    etapa(`${nome}: ${daApi.fora} segundos fora do ar. API ${JSON.stringify(daApi.contagem)}, telas ${JSON.stringify(dasTelas.contagem)}, e a resposta mais lenta levou ${(demora / 1000).toFixed(1)} segundos.`);
  };
  etapa("Publicando uma versão nova.");
  const antes = await readFile(dados("atual"), "utf8"); await enviarCodigo("Versão nova", async origem => { await writeFile(join(origem, "VERSAO_DO_TESTE.md"), "nova\n"); });
  await semRecusa("Troca de versão", async () => certo(await nuvem(["publicar"]), "publicada.", `No ar: ${ORIGEM}`)); const nova = await readFile(dados("atual"), "utf8"); assert.notEqual(nova, antes);

  etapa("Publicando uma versão que não liga.");
  await enviarCodigo("Versão estragada", async (origem, trocar) => { const arquivo = join(origem, "apps/api/src/server.ts"); await writeFile(arquivo, trocar(await readFile(arquivo, "utf8"), [["const portas = ", 'throw new Error("versão estragada de propósito");\nconst portas = ']])); });
  await semRecusa("Volta da versão estragada", async () => recusado(await nuvem(["publicar"]), "versão estragada de propósito", "voltou ao ar, com o banco de antes.")); assert.equal(await readFile(dados("atual"), "utf8"), nova);

  etapa("Voltando uma cópia.");
  certo(await nuvem(["copiar"])); await semRecusa("Volta de cópia", async () => certo(await nuvem(["restaurar", "ultima"], { respostas: ["RESTAURAR"] }), "Voltou a cópia de")); certo(await nuvem(["situacao"]), "Certo     Endereço seguro");

  const vizinhas = await vizinhoAtende(), falhas = vizinhas.filter(({ status, texto }) => status !== 200 || texto !== "sou o vizinho"); assert.deepEqual(falhas.map(({ status, texto }) => `${status} ${texto}`), []); assert.ok(vizinhas.length > 1_000);
  assert.deepEqual(await Promise.all([ocupantes.sistema, ocupantes.traefik].map(retrato)), ocupado, "um sistema que já estava no servidor foi mexido");
  etapa(`Nuvem validada ao lado de outro sistema, que respondeu às ${vizinhas.length} perguntas sem falhar e não foi reiniciado.`);
} catch (erro) { if (servidor.ocupantes) console.error((await servidor.rodar("bash", ["-c", `docker logs --tail 40 ${servidor.ocupantes.traefik} 2>&1`]).catch(() => "")).slice(-6_000)); throw erro;
} finally { for (const parar of sondas) await parar(); await servidor.fechar(); }
