import { eq } from "drizzle-orm";
import { impressaoSchema, preFilaSchema, TERMO_INSCRICAO } from "@gestao-campeira/contracts";
import { impressoes, inscricoes, pre_inscricoes_fila } from "@gestao-campeira/db";
import { v7 } from "uuid";
import { expect, it, vi } from "vitest";
import { z } from "zod";
import { ligarImpressora, portaLivre, RODEIO, SLUG, subirHub, TENANT, INDIVIDUAL } from "./apoio-hub.js";

const PORTAL = "https://rodeio.example";
const INICIO = Buffer.from([0x1b, 0x40]), CORTE = Buffer.from([0x1d, 0x56]);

it("cenário 7: o código da pré-fila vira matrícula em uma chamada e o comprovante chega à impressora do Hub", async () => {
  const porta = await portaLivre();
  let impressora = await ligarImpressora(porta);
  const hub = await subirHub({ contas: { secretaria: "666666", juiz: "444444" }, nuvem: { portalUrl: PORTAL },
    variaveis: { PUBLIC_PORTAL_URL: PORTAL, PRINTER_MODE: "TCP", PRINTER_TCP_HOST: "127.0.0.1", PRINTER_TCP_PORT: String(porta), PRINTER_WIDTH_MM: "80", PRINTER_CODEPAGE: "cp860" } });
  const { base, chamar, cloud, noBancoDoHub, token } = hub;
  hub.aoEncerrar(() => impressora.desligar());
  try {
    // O competidor gera o código no portal da nuvem com o rodeio já correndo; o Hub recebe sozinho.
    const pedido = preFilaSchema.parse({ client_mutation_id: v7(), modalidade_id: INDIVIDUAL, termo_aceite_versao: TERMO_INSCRICAO.versao, membros: [{ nome: "Maria Aparecida Rolim", cpf: "52998224725", data_nascimento: "1990-05-10" }] });
    const gerado = await cloud.inject({ method: "POST", url: `/api/v1/publico/rodeios/${SLUG}/pre-fila`, payload: pedido });
    expect(gerado.statusCode, gerado.body).toBe(201);
    const { codigo_curto } = z.object({ codigo_curto: z.string().length(4) }).parse(gerado.json());
    await vi.waitFor(async () => { expect((await chamar("secretaria", "GET", `rodeios/${RODEIO}/pre-fila/${codigo_curto}`)).status).toBe(200); }, { timeout: 15_000, interval: 200 });

    const caixa = await chamar("secretaria", "POST", "financeiro/caixa/abrir", { client_mutation_id: v7(), rodeio_id: RODEIO, device_id: "balcao", saldo_inicial_centavos: 5000 });
    expect(caixa.status, JSON.stringify(caixa.dados)).toBe(201);
    const { sessao_id } = z.object({ sessao_id: z.string() }).parse(caixa.dados);

    // Uma chamada só: resgata, inscreve, recebe e devolve o comprovante em ESC/POS com o código.
    const resgate = { client_mutation_id: v7(), codigo_curto, sessao_caixa_id: sessao_id, device_id: "balcao", metodo: "DINHEIRO" };
    const matricula = await chamar("secretaria", "POST", `rodeios/${RODEIO}/inscricoes/turbo`, resgate);
    expect(matricula.status, JSON.stringify(matricula.dados)).toBe(201);
    const inscrita = z.object({ inscricao_id: z.string(), codigo_formacao: z.string().regex(/^SEC-\d{4}$/), comprovante_base64: z.string() }).parse(matricula.dados);
    const payload = Buffer.from(inscrita.comprovante_base64, "base64");
    expect(payload.subarray(0, 2)).toEqual(INICIO);
    expect(payload.includes(CORTE)).toBe(true);
    for (const trecho of [inscrita.codigo_formacao, "Maria Aparecida Rolim", "R$ 120,00", `${PORTAL}/r/${SLUG}`]) expect(payload.includes(trecho), trecho).toBe(true);
    // Comprovante não leva documento de ninguém.
    expect(payload.includes("52998224725")).toBe(false);
    expect((await chamar("secretaria", "POST", `rodeios/${RODEIO}/inscricoes/turbo`, { ...resgate, client_mutation_id: v7() })).status).toBe(404);
    await noBancoDoHub(async (db) => {
      expect(await db.select().from(pre_inscricoes_fila).where(eq(pre_inscricoes_fila.codigo_curto, codigo_curto))).toMatchObject([{ status: "RESGATADA", inscricao_gerada_id: inscrita.inscricao_id }]);
      expect(await db.select().from(inscricoes).where(eq(inscricoes.id, inscrita.inscricao_id))).toMatchObject([{ codigo_formacao: inscrita.codigo_formacao, modo_turbo: 1, status_pagamento: "PAGO" }]);
    });

    const imprimir = async (tipo: "INSCRICAO" | "TURNO_CAIXA", registro_id: string, client_mutation_id = v7()) => {
      const resposta = await chamar("secretaria", "POST", `rodeios/${RODEIO}/impressoes`, { client_mutation_id, device_id: "balcao", tipo, registro_id });
      expect(resposta.status, JSON.stringify(resposta.dados)).toBe(200);
      return impressaoSchema.parse(resposta.dados);
    };
    // Nada saiu na bobina até alguém pedir; o pedido repetido não gasta outro papel.
    expect(impressora.trabalhos).toHaveLength(0);
    const id = v7();
    const primeira = await imprimir("INSCRICAO", inscrita.inscricao_id, id);
    expect(primeira.estado).toBe("ENVIADO");
    await vi.waitFor(() => { expect(impressora.trabalhos).toHaveLength(1); });
    expect(impressora.trabalhos[0]).toEqual(payload);
    expect(await imprimir("INSCRICAO", inscrita.inscricao_id, id)).toEqual(primeira);
    expect(impressora.trabalhos).toHaveLength(1);

    // Impressora desligada: o Hub não afirma que saiu nem tenta de novo por conta própria quando ela volta.
    await impressora.desligar();
    const perdida = await imprimir("INSCRICAO", inscrita.inscricao_id);
    expect(perdida.estado).toBe("INCERTO");
    impressora = await ligarImpressora(porta);
    expect(await imprimir("INSCRICAO", inscrita.inscricao_id, perdida.client_mutation_id)).toEqual(perdida);
    expect(impressora.trabalhos).toHaveLength(0);

    // A energia cai com um papel a caminho. O registro deixado pela metade vira "incerto" quando o Hub volta.
    await hub.derrubar("SIGKILL");
    const interrompida = v7(), agora = new Date().toISOString();
    await noBancoDoHub(async (db) => {
      const [modelo] = await db.select().from(impressoes).where(eq(impressoes.client_mutation_id, id));
      if (!modelo) throw new Error("Impressão ausente.");
      expect(modelo).toMatchObject({ tenant_id: TENANT, tipo: "INSCRICAO", registro_id: inscrita.inscricao_id, status: "ENVIADO" });
      await db.insert(impressoes).values({ ...modelo, client_mutation_id: interrompida, status: "EM_ENVIO", criado_em: agora, atualizado_em: agora });
    });
    await hub.ligar();
    expect(await noBancoDoHub((db) => db.select({ status: impressoes.status }).from(impressoes).where(eq(impressoes.client_mutation_id, interrompida)))).toEqual([{ status: "INCERTO" }]);
    expect(impressora.trabalhos).toHaveLength(0);
    // Segunda via é outro pedido, e é o mesmo papel.
    expect((await imprimir("INSCRICAO", inscrita.inscricao_id)).estado).toBe("ENVIADO");
    await vi.waitFor(() => { expect(impressora.trabalhos).toEqual([payload]); });

    const fechamento = await chamar("secretaria", "POST", `financeiro/caixa/${sessao_id}/fechar`, { client_mutation_id: v7(), device_id: "balcao", saldo_declarado_centavos: 17000 });
    expect(fechamento.status, JSON.stringify(fechamento.dados)).toBe(200);
    expect((await imprimir("TURNO_CAIXA", sessao_id)).estado).toBe("ENVIADO");
    await vi.waitFor(() => { expect(impressora.trabalhos).toHaveLength(2); });
    expect(impressora.trabalhos[1]?.includes("FECHAMENTO DE TURNO")).toBe(true);

    const pdf = await fetch(`${base}/api/v1/rodeios/${RODEIO}/impressoes/pdf?tipo=INSCRICAO&registro_id=${inscrita.inscricao_id}`, { headers: { authorization: `Bearer ${token("secretaria")}` } });
    expect(pdf.status).toBe(200);
    expect(pdf.headers.get("content-type")).toBe("application/pdf");
    expect(Buffer.from(await pdf.arrayBuffer()).subarray(0, 5).toString()).toBe("%PDF-");
    expect((await chamar("juiz", "POST", `rodeios/${RODEIO}/impressoes`, { client_mutation_id: v7(), device_id: "tablet", tipo: "INSCRICAO", registro_id: inscrita.inscricao_id })).status).toBe(403);
  } finally { await hub.encerrar(); }
}, 120_000);
