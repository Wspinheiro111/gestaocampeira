import { hash } from "bcryptjs";
import { eq, inArray } from "drizzle-orm";
import { cpfSchema, configMidiaSchema, membrosParaRodeioSchema, tiroDeLacoConfigSchema, type TiroDeLacoConfig } from "@gestao-campeira/contracts";
import { databaseUrl, openDatabase } from "./client.js";
import * as s from "./schema.js";

// Stable UUIDv7 fixture namespace. Never use these IDs as an application UUID generator.
const id = (n: number) => `018f7f11-0000-7000-8000-${n.toString(16).padStart(12, "0")}`;
const now = new Date().toISOString();
const eventDate = (offset: number) => new Date(Date.now() + offset * 86_400_000 - 3 * 3_600_000).toISOString().slice(0, 10);
const dateStart = eventDate(10);
const dateEnd = eventDate(12);
const tenant = id(1), rodeio = id(2), draft = id(3), c1 = id(4), vp = id(5);
const dupla = id(20), duelo = id(21), quarteto = id(22), vaca = id(23), individual = id(24), catVaca = id(25);
const diretor = id(101);
const scope = { tenant_id: tenant, rodeio_id: rodeio };
const timestamps = { created_at: now, updated_at: now };
const cpf = (n: number) => {
  const base = `900${String(n).padStart(6, "0")}`;
  const digit = (value: string) => { const sum = [...value].reduce((total, d, i) => total + Number(d) * (value.length + 1 - i), 0); const r = (sum * 10) % 11; return r === 10 ? 0 : r; };
  const first = base + digit(base);
  return cpfSchema.parse(first + digit(first));
};
const fixtureNames = ["João Silveira", "Antônio Fagundes", "Pedro Silveira", "Rafael Oliveira", "Lucas Machado", "Mateus Borges", "Gustavo Nunes", "Bruno Duarte", "André Ferreira", "Tiago Cardoso", "Marcos Ribeiro", "Felipe Rodrigues", "Leonardo Costa", "Vinícius Lima", "Gabriel Gomes", "Diego Martins", "Henrique Alves", "Eduardo Souza", "Rodrigo Moraes", "Carlos Santos", "Ana Ribeiro", "Mariana Lopes", "Camila Nunes", "Isabela Duarte", "Pedro Henrique Silveira", "Maria Clara Borges", "João Miguel Fagundes", "Laura Oliveira", "Miguel Machado", "Sofia Gomes"];
const competitors = fixtureNames.map((nome, i) => {
  const menor = i >= 24;
  const year = Number(dateStart.slice(0, 4)) - (menor ? 9 + (i % 3) : i === 0 ? 47 : 20 + (i % 25));
  const birth = `${year}-01-15`;
  const guardian = menor ? { responsavel_legal_nome: `Responsável de demonstração ${i - 23}`, responsavel_legal_cpf: cpf(500 + i), consentimento_lgpd_em: now, consentimento_lgpd_versao: "DEMO-1", mascarar_nome_publico: (i < 26 ? 1 : 0) as 0 | 1 } : undefined;
  const input = { cpf: cpf(i + 1), nome, data_nascimento: birth, entidade_padrao_id: id(200 + (i % 6)), ...(guardian ? { consentimento: guardian } : {}) };
  membrosParaRodeioSchema({ dataInicio: dateStart, exigeIdade: true, exigeResponsavel: menor, tamanhoEquipe: 1, permiteTurboSimplificado: false }).parse([input]);
  return { id: id(300 + i), input, row: { id: id(300 + i), cpf: input.cpf, nome, data_nascimento: birth, genero: i >= 20 && i <= 23 || i === 25 || i === 27 || i === 29 ? "F" : "M", entidade_padrao_id: input.entidade_padrao_id, ...guardian, ...timestamps } };
});
const person = (i: number) => { const result = competitors[i]; if (!result) throw new Error("Competidor de demonstração inexistente."); return result; };
const baseRules = (forcas: TiroDeLacoConfig["forcas"], voltas: number, armadas = 1): TiroDeLacoConfig => ({ modo_avaliacao: "ACUMULATIVO_FORCAS", armadas_por_volta: armadas, voltas_classificatorias: voltas, forcas, desempate: "MATA_MATA_MORTE_SUBITA", permite_acordo_racha: true, premiacao: { tipo: "VALOR_FIXO", valores_fixos_centavos: { "1": 50000, "2": 25000 } } });
const ruleJson = (rules: TiroDeLacoConfig) => JSON.stringify(tiroDeLacoConfigSchema.parse(rules));
const defaultMedia = JSON.stringify(configMidiaSchema.parse({ intervaloRotacaoSegundos: 10, broadcastDelayMs: 1500, mostrarPatrocinadoresOverlay: true }));

if (process.env.NODE_ENV === "production" || !databaseUrl().startsWith("file:")) throw new Error("Seed exclusivamente local e de demonstração; produção e bancos remotos são proibidos.");
const { db, client } = await openDatabase();
try {
  await db.transaction(async (tx) => {
    const existing = await tx.select({ id: s.tenants.id }).from(s.tenants).where(eq(s.tenants.id, tenant));
    if (existing.length) {
      // A existência do tenant isoladamente não comprova a conclusão do seed.
      // Verificar identidades, não contagens globais: novos dados legítimos são preservados.
      const expected = (start: number, size: number) => Array.from({ length: size }, (_, i) => id(start + i));
      const memberIds = Array.from({ length: 38 }, (_, i) => i + 1).flatMap((entry) => expected(3000 + entry * 10, entry <= 20 ? 2 : entry <= 24 ? 4 : 1));
      const fixtureCounts = [
        await tx.select({ id: s.usuarios.id }).from(s.usuarios).where(inArray(s.usuarios.id, expected(100, 7))),
        await tx.select({ id: s.entidades_tradicionalistas.id }).from(s.entidades_tradicionalistas).where(inArray(s.entidades_tradicionalistas.id, expected(200, 6))),
        await tx.select({ id: s.competidores.id }).from(s.competidores).where(inArray(s.competidores.id, expected(300, 30))),
        await tx.select({ id: s.rodeios.id }).from(s.rodeios).where(inArray(s.rodeios.id, [rodeio, draft])),
        await tx.select({ id: s.canchas.id }).from(s.canchas).where(inArray(s.canchas.id, [c1, vp])),
        await tx.select({ id: s.modalidades.id }).from(s.modalidades).where(inArray(s.modalidades.id, [dupla, duelo, quarteto, vaca, individual])),
        await tx.select({ id: s.categorias.id }).from(s.categorias).where(eq(s.categorias.id, catVaca)),
        await tx.select({ id: s.inscricoes.id }).from(s.inscricoes).where(inArray(s.inscricoes.id, expected(1001, 38))),
        await tx.select({ id: s.inscricao_membros.id }).from(s.inscricao_membros).where(inArray(s.inscricao_membros.id, memberIds)),
        await tx.select({ id: s.pre_inscricoes_fila.id }).from(s.pre_inscricoes_fila).where(inArray(s.pre_inscricoes_fila.id, expected(7000, 3))),
        await tx.select({ id: s.patrocinadores_midia.id }).from(s.patrocinadores_midia).where(inArray(s.patrocinadores_midia.id, expected(8000, 4))),
        await tx.select({ id: s.preflight_checklists.id }).from(s.preflight_checklists).where(eq(s.preflight_checklists.id, id(6))),
      ];
      const counts = [7, 6, 30, 2, 2, 5, 1, 38, 70, 3, 4, 1];
      if (fixtureCounts.some((rows, i) => rows.length !== counts[i])) throw new Error("Seed incompleto ou alterado: restaure a fixture em um banco descartável novo; nenhuma correção automática foi aplicada.");
      console.log("Seed já aplicado; registros de demonstração conferidos e dados existentes preservados.");
      return;
    }
    const present = await tx.select({ id: s.tenants.id }).from(s.tenants).limit(1);
    if (present.length) throw new Error("Seed recusado: banco não vazio.");
    await tx.insert(s.tenants).values({ id: tenant, nome_entidade: "CTG Sentinela das Missões", slug: "ctg-sentinela-das-missoes", cidade: "Santo Ângelo", uf: "RS", regiao_tradicionalista: "3ª RT", ...timestamps });
    const users = [
      ["Patrão", "patrao", "PATRAO", "111111"], ["Diretor Campeiro", "diretor", "DIRETOR_CAMPEIRO", "222222"], ["Juiz Chefe", "juiz-chefe", "JUIZ_CHEFE", "333333"], ["Juiz C1", "juiz-c1", "JUIZ", "444444"], ["Juiz VP", "juiz-vp", "JUIZ", "444445"], ["Narrador", "narrador", "NARRADOR", "555555"], ["Secretaria", "secretaria", "SECRETARIA", "666666"],
    ] as const;
    await tx.insert(s.usuarios).values(await Promise.all(users.map(async ([nome, email, role, pin], i) => ({ id: id(100 + i), tenant_id: tenant, nome, email: `${email}@sentinela.com.br`, role, pin_cancha_hash: await hash(pin, 12), ...(i === 0 ? { password_hash: await hash("campeira123", 12) } : {}), created_at: now }))));
    const entities = [["CTG Sentinela das Missões", "Santo Ângelo", "CTG"], ["Piquete Estância Missioneira", "Entre-Ijuís", "PIQUETE"], ["CTG Rincão das Missões", "São Luiz Gonzaga", "CTG"], ["Piquete Porteira do Sul", "Giruá", "PIQUETE"], ["CTG Querência do Noroeste", "Santa Rosa", "CTG"], ["Piquete Laço e Tradição", "Cerro Largo", "PIQUETE"]] as const;
    await tx.insert(s.entidades_tradicionalistas).values(entities.map(([nome, cidade, tipo], i) => ({ id: id(200 + i), nome, cidade, uf: "RS", tipo, created_at: now })));
    await tx.insert(s.competidores).values(competitors.map((c) => c.row));
    await tx.insert(s.rodeios).values([
      { id: rodeio, tenant_id: tenant, nome: "38º Rodeio Crioulo Internacional de Santo Ângelo", slug: "38-rodeio-santo-angelo", local_parque: "Parque de Rodeios — demonstração", cidade: "Santo Ângelo", uf: "RS", data_inicio: dateStart, data_fim: dateEnd, status: "INSCRICOES_ABERTAS", preflight_aprovado_em: now, preflight_aprovado_por: diretor, config_midia_json: defaultMedia, ...timestamps },
      { id: draft, tenant_id: tenant, nome: "Rodeio de ensaio — Pré-Voo pendente", slug: "rodeio-ensaio-pre-voo", local_parque: "Parque de Rodeios — demonstração", cidade: "Santo Ângelo", uf: "RS", data_inicio: eventDate(20), data_fim: eventDate(22), status: "RASCUNHO", config_midia_json: defaultMedia, ...timestamps },
    ]);
    await tx.insert(s.preflight_checklists).values({ id: id(6), ...scope, check_banco_wal_ok: 1, check_https_lan_ok: 1, check_impressora_ok: 1, check_tablet_jurado_ok: 1, check_ensaio_5_armadas_ok: 1, check_contingencia_pdf_ok: 1, detalhes_diagnostico_json: JSON.stringify({ origem: "SEED_DEMONSTRACAO", diagnosticoFisicoExecutado: false }), executado_por: diretor, executado_em: now, aprovado: 1 });
    await tx.insert(s.canchas).values([{ id: c1, ...scope, nome: "Cancha Principal", codigo: "C1", created_at: now }, { id: vp, ...scope, nome: "Cancha Vaca Parada", codigo: "VP", created_at: now }]);
    const common = { ...scope, cancha_padrao_id: c1, tipo_motor: "TIRO_DE_LACO", ...timestamps };
    await tx.insert(s.modalidades).values([
      { ...common, id: dupla, nome: "Laço Dupla", tamanho_equipe: 2, valor_online_centavos: 24000, valor_balcao_centavos: 26000, intervalo_minimo_descanso: 4, config_regras_json: ruleJson(baseRules([{ nome: "A", min_armadas: 7, max_armadas: 8 }, { nome: "B", min_armadas: 5, max_armadas: 6 }, { nome: "C", min_armadas: 4, max_armadas: 4 }], 4)) },
      { ...common, id: duelo, nome: "Duelo Individual — Taça das Missões", modo_avaliacao: "ELIMINACAO_DIRETA", valor_online_centavos: 12000, valor_balcao_centavos: 15000, valor_recompra_centavos: 15000, permite_recompra: 1, max_recompras: 1, config_regras_json: ruleJson({ ...baseRules([], 1), modo_avaliacao: "ELIMINACAO_DIRETA", eliminacao_direta: { min_armadas_por_volta_para_seguir: 1, volta_corte_recompra: 1 } }) },
      { ...common, id: quarteto, nome: "Laço Quarteto", tamanho_equipe: 4, valor_online_centavos: 40000, valor_balcao_centavos: 44000, config_regras_json: ruleJson(baseRules([{ nome: "A", min_armadas: 10, max_armadas: 12 }, { nome: "B", min_armadas: 7, max_armadas: 9 }, { nome: "C", min_armadas: 4, max_armadas: 6 }], 3)) },
      { ...common, id: vaca, nome: "Vaca Parada — Piá e Prendinha", cancha_padrao_id: vp, tipo_motor: "VACA_PARADA", valor_online_centavos: 4000, valor_balcao_centavos: 4000, config_regras_json: ruleJson(baseRules([{ nome: "A", min_armadas: 4, max_armadas: 5 }, { nome: "B", min_armadas: 2, max_armadas: 3 }, { nome: "C", min_armadas: 0, max_armadas: 1 }], 1, 5)) },
      { ...common, id: individual, nome: "Tiro de Laço Individual", valor_online_centavos: 10000, valor_balcao_centavos: 12000, config_regras_json: ruleJson(baseRules([{ nome: "A", min_armadas: 4, max_armadas: 4 }, { nome: "B", min_armadas: 3, max_armadas: 3 }, { nome: "C", min_armadas: 2, max_armadas: 2 }], 4)) },
    ]);
    await tx.insert(s.categorias).values({ id: catVaca, modalidade_id: vaca, nome: "Piá e Prendinha", idade_max: 12, exige_responsavel_menor: 1 });
    let entryNo = 0;
    async function entry(mod: string, indexes: number[], cents: number, category?: string) {
      entryNo += 1;
      const entryId = id(1000 + entryNo);
      const members = indexes.map(person);
      membrosParaRodeioSchema({ dataInicio: dateStart, exigeIdade: true, exigeResponsavel: category === catVaca, tamanhoEquipe: indexes.length, permiteTurboSimplificado: false }).parse(members.map((m) => m.input));
      await tx.insert(s.inscricoes).values({ id: entryId, client_mutation_id: id(2000 + entryNo), ...scope, modalidade_id: mod, categoria_id: category, codigo_formacao: `ON-${String(entryNo).padStart(4, "0")}`, nome_equipe: members.map((m) => m.row.nome.split(" ")[0]).join(" / "), status_pagamento: "PENDENTE", valor_devido_centavos: cents, termo_aceite_versao: "DEMO-1", termo_aceite_em: now, termo_aceite_ip: "127.0.0.1", ...timestamps });
      await tx.insert(s.inscricao_membros).values(members.map((m, i) => ({ id: id(3000 + entryNo * 10 + i), inscricao_id: entryId, competidor_id: m.id, ordem_na_equipe: i + 1, ...(m.id === person(0).id || m.id === person(2).id ? { nome_cavalo_opcional: "Malacara", chave_cavalo_compartilhado: "DEMO-MALACARA" } : {}) })));
      return entryId;
    }
    for (let i = 0; i < 20; i++) {
      const pair = i < 3 ? [0, 1] : i < 6 ? [2, 3] : [(i * 2) % 24, (i * 2 + 1) % 24];
      await entry(dupla, pair, 24000);
    }
    for (let i = 0; i < 4; i++) await entry(quarteto, [i * 4, i * 4 + 1, i * 4 + 2, i * 4 + 3], 40000);
    for (let i = 24; i < 30; i++) await entry(vaca, [i], 4000, catVaca);
    for (let i = 0; i < 4; i++) { await entry(individual, [i], 10000); await entry(duelo, [i + 4], 12000); }
    const preRows = [["A7K2", dupla, [6, 7]], ["M4P9", individual, [9]], ["T8R3", vaca, [28]]] as const;
    await tx.insert(s.pre_inscricoes_fila).values(preRows.map(([codigo, mod, indices], i) => ({ id: id(7000 + i), ...scope, modalidade_id: mod, categoria_id: mod === vaca ? catVaca : undefined, codigo_curto: codigo, payload_membros_json: JSON.stringify(membrosParaRodeioSchema({ dataInicio: dateStart, exigeIdade: true, exigeResponsavel: mod === vaca, tamanhoEquipe: indices.length, permiteTurboSimplificado: false }).parse(indices.map((n) => person(n).input))), expira_em: new Date(Date.now() + 12 * 3_600_000).toISOString(), created_at: now })));
    const sponsors = [["Estância Missioneira", "MASTER", 5], ["Selaria do Pampa", "OURO", 3], ["Armazém da Querência", "PRATA", 2], ["Erva-Mate do Rincão", "APOIO", 1]] as const;
    await tx.insert(s.patrocinadores_midia).values(sponsors.map(([nome_empresa, cota, peso_rotacao], i) => ({ id: id(8000 + i), ...scope, nome_empresa, cota, peso_rotacao, logo_url: `/demo/patrocinador-${i + 1}.svg` })));
    console.log(`Seed de demonstração: 1 tenant, 2 rodeios (1 rascunho), 2 canchas, 5 modalidades, ${competitors.length} competidores, ${entryNo} inscrições, 3 pré-filas, 4 patrocinadores.`);
  });
} finally { client.close(); }
