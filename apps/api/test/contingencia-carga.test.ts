import { execFileSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { asc, eq } from "drizzle-orm";
import { unzipSync } from "fflate";
import { PDFDocument } from "pdf-lib";
import { cpfSchema } from "@gestao-campeira/contracts";
import { canchas, competidores, inscricao_membros, inscricoes, julgamentos, modalidades, openDatabase, ordem_chamada, rodeios, usuarios, voltas_baterias } from "@gestao-campeira/db";
import { v7 } from "uuid";
import { expect, it } from "vitest";
import { criarApi } from "../src/app.js";

it("exporta 300 inscrições e 1.200 armadas em um retrato completo", async () => {
  const pasta = await mkdtemp(join(tmpdir(), "camp-contingencia-carga-"));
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
      if (!modalidade || !diretor || !juiz) throw new Error("Fixtures ausentes.");
      const [modelo] = await db.select().from(inscricoes).where(eq(inscricoes.modalidade_id, modalidade.id)).orderBy(asc(inscricoes.id)).limit(1);
      if (!modelo) throw new Error("Inscrição ausente.");
      const agora = new Date().toISOString(), voltaId = v7();
      const regras = JSON.parse(modalidade.config_regras_json);
      await db.update(modalidades).set({ config_regras_json: JSON.stringify({ ...regras, armadas_por_volta: 2 }) }).where(eq(modalidades.id, modalidade.id));
      await db.update(rodeios).set({ status: "EM_ANDAMENTO" }).where(eq(rodeios.id, rodeioId));
      await db.insert(voltas_baterias).values({ id: voltaId, tenant_id: modalidade.tenant_id, modalidade_id: modalidade.id, cancha_id: canchaId, numero_volta: 1, fase: "CLASSIFICATORIA", status: "EM_ANDAMENTO", created_at: agora });
      await db.update(canchas).set({ volta_ativa_id: voltaId }).where(eq(canchas.id, canchaId));
      const entradas = Array.from({ length: 300 }, (_, i) => ({ ...modelo, id: v7(), client_mutation_id: v7(), codigo_formacao: `CARGA-${String(i + 1).padStart(4, "0")}`, status_pagamento: "PAGO" }));
      for (let i = 0; i < entradas.length; i += 50) await db.insert(inscricoes).values(entradas.slice(i, i + 50));
      const gerarCpf = (n: number) => {
        const base = `910${String(n).padStart(6, "0")}`;
        const digito = (valor: string) => { const soma = [...valor].reduce((total, d, i) => total + Number(d) * (valor.length + 1 - i), 0); const resto = (soma * 10) % 11; return resto === 10 ? 0 : resto; };
        const primeiro = base + digito(base);
        return cpfSchema.parse(primeiro + digito(primeiro));
      };
      const pessoas = Array.from({ length: 600 }, (_, i) => ({ id: v7(), cpf: gerarCpf(i + 1), nome: `Laçador da Serra ${String(i + 1).padStart(4, "0")}`, data_nascimento: "1990-01-01", created_at: agora, updated_at: agora }));
      for (let i = 0; i < pessoas.length; i += 100) await db.insert(competidores).values(pessoas.slice(i, i + 100));
      const membros = entradas.flatMap((item, i) => pessoas.slice(i * 2, i * 2 + 2).map((pessoa, ordem) => ({ id: v7(), inscricao_id: item.id, competidor_id: pessoa.id, ordem_na_equipe: ordem + 1 })));
      for (let i = 0; i < membros.length; i += 100) await db.insert(inscricao_membros).values(membros.slice(i, i + 100));
      const fila = entradas.map((item, i) => {
        const primeiro = membros[i * 2];
        if (!primeiro) throw new Error("Integrante ausente.");
        return { id: v7(), volta_id: voltaId, inscricao_id: item.id, posicao: i + 1, status: "CONCLUIDO", competidor_atual_id: primeiro.competidor_id };
      });
      for (let i = 0; i < fila.length; i += 100) await db.insert(ordem_chamada).values(fila.slice(i, i + 100));
      const registros = membros.flatMap((membro) => [1, 2].map((tentativa) => ({ id: v7(), client_mutation_id: v7(), tenant_id: modalidade.tenant_id, rodeio_id: rodeioId, cancha_id: canchaId, volta_id: voltaId, inscricao_id: membro.inscricao_id, competidor_id: membro.competidor_id, numero_tentativa: tentativa, resultado_binario: tentativa === 1 ? "POSITIVA" : "NEGATIVA", juiz_id: juiz.id, device_id: "carga", occurred_at: agora, created_at: agora })));
      expect(registros).toHaveLength(1200);
      for (let i = 0; i < registros.length; i += 100) await db.insert(julgamentos).values(registros.slice(i, i + 100));
      api = await criarApi({ databaseUrl, jwtSecret: "chave-exclusiva-do-teste-http-com-mais-de-32-bytes", webOrigin: "http://localhost:3000", servico: "HUB" });
      const token = api.jwt.sign({ sub: diretor.id, tenant_id: modalidade.tenant_id, rodeio_id: rodeioId });
      const inicio = performance.now();
      const resposta = await api.inject({ method: "GET", url: `/api/v1/canchas/${canchaId}/contingencia/export`, headers: { authorization: `Bearer ${token}` } });
      const duracao = performance.now() - inicio;
      expect(resposta.statusCode, resposta.body).toBe(200);
      const arquivos = unzipSync(resposta.rawPayload);
      const csv = new TextDecoder().decode(arquivos["contingencia.csv"]);
      expect(csv.trim().split("\r\n")).toHaveLength(1201);
      expect(csv).toContain("CARGA-0001");
      expect(csv).toContain("CARGA-0300");
      expect(csv).toContain("Laçador da Serra 0001");
      expect(csv).toContain("Laçador da Serra 0600");
      expect(csv).not.toContain(pessoas[0]!.cpf);
      expect((await PDFDocument.load(arquivos["contingencia.pdf"]!)).getPageCount()).toBeGreaterThan(1);
      await writeFile(join(pasta, "carga.pdf"), arquivos["contingencia.pdf"]!);
      try {
        const texto = execFileSync("pdftotext", [join(pasta, "carga.pdf"), "-"], { encoding: "utf8" });
        expect(texto).toContain("CARGA-0001");
        expect(texto).toContain("CARGA-0300");
        expect(texto).not.toContain(pessoas[0]!.cpf);
        expect(texto.match(/CARGA-\d{4}/gu)).toHaveLength(300);
        expect(texto.match(/\bPositiva\b/gu)).toHaveLength(600);
        expect(texto.match(/\bNegativa\b/gu)).toHaveLength(600);
      } catch (erro) {
        if (!(erro instanceof Error && "code" in erro && erro.code === "ENOENT")) throw erro;
      }
      // A medição é reportada em todas as execuções; a verificação de um segundo pode ser ligada no ambiente-alvo.
      process.stdout.write(`Contingência 300/1200: ${Math.round(duracao)} ms\n`);
      if (process.env.GESTAO_CAMPEIRA_BENCHMARK === "1") expect(duracao).toBeLessThan(1000);
    } finally { client.close(); }
  } finally { await api?.close(); await rm(pasta, { recursive: true, force: true }); }
}, 45_000);
