import { execFileSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { asc, eq, inArray } from "drizzle-orm";
import { unzipSync } from "fflate";
import { PDFDocument } from "pdf-lib";
import { canchas, competidores, inscricao_membros, inscricoes, modalidades, openDatabase, ordem_chamada, rodeios, tenants, usuarios } from "@gestao-campeira/db";
import { v7 } from "uuid";
import { expect, it } from "vitest";
import { criarApi } from "../src/app.js";

it("exporta PDF e CSV coerentes, protege o acesso e preserva conflitos e privacidade", async () => {
  const pasta = await mkdtemp(join(tmpdir(), "camp-contingencia-"));
  const databaseUrl = pathToFileURL(join(pasta, "hub.db")).href;
  const rodeioId = "018f7f11-0000-7000-8000-000000000002", canchaId = "018f7f11-0000-7000-8000-000000000004";
  let api: Awaited<ReturnType<typeof criarApi>> | undefined;
  try {
    for (const tarefa of ["migrate", "seed"]) execFileSync(process.execPath, ["--import", "tsx", `src/${tarefa}.ts`], { cwd: fileURLToPath(new URL("../../../packages/db/", import.meta.url)), env: { ...process.env, NODE_ENV: "test", DATABASE_URL: databaseUrl } });
    const { client, db } = await openDatabase({ url: databaseUrl });
    try {
      const [modalidade] = await db.select().from(modalidades).where(eq(modalidades.nome, "Laço Dupla"));
      const [diretor] = await db.select().from(usuarios).where(eq(usuarios.role, "DIRETOR_CAMPEIRO"));
      const [juiz] = await db.select().from(usuarios).where(eq(usuarios.role, "JUIZ"));
      const [narrador] = await db.select().from(usuarios).where(eq(usuarios.role, "NARRADOR"));
      const [secretaria] = await db.select().from(usuarios).where(eq(usuarios.role, "SECRETARIA"));
      if (!modalidade || !diretor || !juiz || !narrador || !secretaria) throw new Error("Fixtures ausentes.");
      const candidatas = await db.select().from(inscricoes).where(eq(inscricoes.modalidade_id, modalidade.id)).orderBy(asc(inscricoes.id)).limit(2);
      await db.update(inscricoes).set({ status_pagamento: "PAGO" }).where(inArray(inscricoes.id, candidatas.map((item) => item.id)));
      await db.update(modalidades).set({ intervalo_minimo_descanso: 0 }).where(eq(modalidades.id, modalidade.id));
      await db.update(rodeios).set({ status: "EM_ANDAMENTO" }).where(eq(rodeios.id, rodeioId));
      const outroTenant = v7(), outroUsuario = v7(), agora = new Date().toISOString();
      await db.insert(tenants).values({ id: outroTenant, nome_entidade: "Outro CTG", slug: `outro-${outroTenant}`, cidade: "Bagé", uf: "RS", created_at: agora, updated_at: agora });
      await db.insert(usuarios).values({ id: outroUsuario, tenant_id: outroTenant, nome: "Outro Diretor", role: "DIRETOR_CAMPEIRO", created_at: agora });
      api = await criarApi({ databaseUrl, jwtSecret: "chave-exclusiva-do-teste-http-com-mais-de-32-bytes", webOrigin: "http://localhost:3000", servico: "HUB" });
      const token = (sub: string, tenant_id = modalidade.tenant_id) => api!.jwt.sign({ sub, tenant_id });
      const diretorToken = token(diretor.id), juizToken = token(juiz.id), narradorToken = token(narrador.id), secretariaToken = token(secretaria.id);
      const url = `/api/v1/canchas/${canchaId}/contingencia/export`;
      const get = (credencial?: string, query = "") => api!.inject({ method: "GET", url: `${url}${query}`, ...(credencial ? { headers: { authorization: `Bearer ${credencial}` } } : {}) });
      expect((await get()).statusCode).toBe(401);
      expect((await get(juizToken)).statusCode).toBe(403);
      expect((await get(token(outroUsuario, outroTenant))).statusCode).toBe(404);
      expect((await get(diretorToken, "?formato=doc")).statusCode).toBe(422);
      const vazio = await get(secretariaToken);
      expect(vazio.statusCode, vazio.body).toBe(200);
      expect(vazio.headers["content-type"]).toContain("application/zip");
      expect(vazio.headers["cache-control"]).toBe("no-store");
      const vazioArquivos = unzipSync(vazio.rawPayload);
      expect(Object.keys(vazioArquivos).sort()).toEqual(["contingencia.csv", "contingencia.pdf"]);
      expect((await PDFDocument.load(vazioArquivos["contingencia.pdf"]!)).getPageCount()).toBe(1);
      const post = (rota: string, credencial: string, payload: object) => api!.inject({ method: "POST", url: `/api/v1/${rota}`, headers: { authorization: `Bearer ${credencial}` }, payload });
      const sorteio = await post(`modalidades/${modalidade.id}/voltas/gerar-ordem`, diretorToken, { client_mutation_id: v7(), cancha_id: canchaId, device_id: "diretor" });
      expect(sorteio.statusCode, sorteio.body).toBe(201);
      const volta: string = sorteio.json().volta_id;
      const chamada = await post(`canchas/${canchaId}/chamar-proximo`, diretorToken, { client_mutation_id: v7(), device_id: "diretor" });
      expect(chamada.statusCode).toBe(200);
      const inscricao: string = chamada.json().inscricao_id;
      const membros = await db.select().from(inscricao_membros).where(eq(inscricao_membros.inscricao_id, inscricao)).orderBy(asc(inscricao_membros.ordem_na_equipe));
      if (!membros[0] || !membros[1]) throw new Error("Equipe incompleta.");
      await db.update(competidores).set({ nome: "=Eva Segredo", apelido_cancha: null, mascarar_nome_publico: 1, telefone_whatsapp: "SEGREDO-TELEFONE" }).where(eq(competidores.id, membros[0].competidor_id));
      await db.update(competidores).set({ nome: "João 🐎", apelido_cancha: null, mascarar_nome_publico: 0 }).where(eq(competidores.id, membros[1].competidor_id));
      const lancar = (competidor_id: string, tentativa: number, resultado_binario: string) => post(`canchas/${canchaId}/julgamentos`, juizToken, { client_mutation_id: v7(), volta_id: volta, inscricao_id: inscricao, competidor_id, numero_tentativa: tentativa, resultado_binario, device_id: "juiz", occurred_at: new Date().toISOString() });
      expect((await lancar(membros[0].competidor_id, 1, "POSITIVA")).statusCode).toBe(201);
      const conflito = await lancar(membros[0].competidor_id, 1, "NEGATIVA");
      expect(conflito.statusCode).toBe(201);
      expect(conflito.json()).toMatchObject({ conflito: true });
      expect((await lancar(membros[1].competidor_id, 1, "REPETICAO")).statusCode).toBe(201);
      const csvResposta = await get(narradorToken, "?formato=csv");
      expect(csvResposta.statusCode, csvResposta.body).toBe(200);
      expect(csvResposta.headers["content-type"]).toContain("text/csv");
      const csv = csvResposta.body;
      expect(csv).toContain("'=Eva S.");
      expect(csv).toContain("João 🐎");
      expect(csv).not.toContain("Segredo");
      expect(csv).not.toContain("SEGREDO-TELEFONE");
      expect(csv).toContain("Positiva");
      expect(csv).toContain("Negativa");
      expect(csv).toContain("Repetição");
      expect(csv).toContain("Conflito pendente");
      const pdfResposta = await get(diretorToken, "?formato=pdf");
      expect(pdfResposta.statusCode, pdfResposta.body).toBe(200);
      expect(pdfResposta.headers["content-type"]).toContain("application/pdf");
      const pdf = await PDFDocument.load(pdfResposta.rawPayload);
      expect(pdf.getPages()[0]?.getSize()).toEqual({ width: 595.28, height: 841.89 });
      await writeFile(join(pasta, "contingencia.pdf"), pdfResposta.rawPayload);
      // Extração adicional quando o utilitário estiver instalado; a validade estrutural é sempre testada acima.
      try {
        const texto = execFileSync("pdftotext", [join(pasta, "contingencia.pdf"), "-"], { encoding: "utf8" });
        expect(texto).toContain("=Eva S.");
        expect(texto).toContain("Conflito pendente");
        expect(texto).not.toContain("SEGREDO-TELEFONE");
      } catch (erro) {
        if (!(erro instanceof Error && "code" in erro && erro.code === "ENOENT")) throw erro;
      }
      const zip = await get(diretorToken);
      const arquivos = unzipSync(zip.rawPayload);
      const csvZip = new TextDecoder().decode(arquivos["contingencia.csv"]);
      expect(csvZip).toContain("Conflito pendente");
      expect((await PDFDocument.load(arquivos["contingencia.pdf"]!)).getPageCount()).toBeGreaterThan(0);
      await writeFile(join(pasta, "zip.pdf"), arquivos["contingencia.pdf"]!);
      try {
        const texto = execFileSync("pdftotext", [join(pasta, "zip.pdf"), "-"], { encoding: "utf8" });
        const instante = csvZip.match(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z/u)?.[0];
        expect(instante).toBeDefined();
        expect(texto).toContain(instante);
      } catch (erro) {
        if (!(erro instanceof Error && "code" in erro && erro.code === "ENOENT")) throw erro;
      }
      const fila = await db.select().from(ordem_chamada).where(eq(ordem_chamada.volta_id, volta)).orderBy(asc(ordem_chamada.posicao));
      const aguardando = fila.find((item) => item.status === "AGUARDANDO");
      if (!aguardando) throw new Error("Inscrição aguardando ausente.");
      await db.update(ordem_chamada).set({ status: "NA_BRETE" }).where(eq(ordem_chamada.id, aguardando.id));
      const filaInconsistente = await get(diretorToken);
      expect(filaInconsistente.statusCode).toBe(409);
      expect(filaInconsistente.json().erro).toContain("brete");
      await db.update(ordem_chamada).set({ status: "AGUARDANDO" }).where(eq(ordem_chamada.id, aguardando.id));
      expect((await db.select().from(canchas).where(eq(canchas.id, canchaId)))[0]?.volta_ativa_id).toBe(volta);
    } finally { client.close(); }
  } finally { await api?.close(); await rm(pasta, { recursive: true, force: true }); }
}, 45_000);
