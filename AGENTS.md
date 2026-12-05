# AGENTS.md — GestãoCampeira

Fonte normativa: leia integralmente `SPEC_GESTAO_CAMPEIRA_v2.1.md` antes de alterar código. Execute uma etapa por vez; não avance sem autorização e gates reais (typecheck e testes). Identifique conflitos de requisitos explicitamente. Não reescreva regras do domínio nem simule integrações.

## Invariantes

- Node 22, pnpm 9+, Turborepo; TypeScript strict e noUncheckedIndexedAccess em todo o monorepo. Proibidos tipos de escape, supressões de erro, stubs e validações fictícias. UI, erros, impressos e dados de demonstração em pt-BR campeiro.
- Uma fonte de schema: `packages/db/src/schema.ts` (Drizzle sqlite-core), mesmas migrations para Hub e Nuvem LibSQL. Local: WAL, synchronous FULL, foreign_keys ON, busy_timeout 5000; ativar recursive_triggers para proteger registros contra REPLACE. Datas UTC ISO-8601 TEXT, datas civis YYYY-MM-DD, IDs UUIDv7 TEXT, flags 0/1, JSON TEXT validado por Zod e dinheiro INTEGER em centavos. Não criar schema paralelo.
- Single-Writer: Nuvem pré-evento (cadastros, pré-fila, inscrições ON-); Hub LAN durante o rodeio (julgamentos, voltas, ordem, inscrições SEC- e caixa). Nuvem espelha stream sequencial, idempotente. Nenhuma escrita concorrente de dois domínios sobre a mesma autoridade. Tablet offline mantém local_outbox persistente e drena em ordem cronológica.
- Toda mutação exige client_mutation_id UUIDv7; replay sem duplicação, sem reutilização para payload diferente. Recibos e alterações na mesma transação. Webhooks também deduplicados por gateway_payment_id. Event store/outbox é único; prefila_balcao é visão da tabela pre_inscricoes_fila, sync_outbox é visão de local_event_store; não duplicar armazenamento.
- Nunca excluir fisicamente julgamentos, inscrições, transações financeiras ou logs de auditoria. Julgamentos: correção por nova versão, metadados de supersessão e auditoria; dois tablets concorrentes: primeiro ativo, segundo superseded e conflito para revisão. Não reativar julgamento substituído. Auditoria e evidências de PIN imutáveis. Triggers da migration complementam constraints Drizzle; preservar em migrations futuras. Sem REPLACE em tabelas protegidas.
- Multi-tenant: tenant autenticado, consultas e vínculos validados pelo tenant/rodeio/cancha, inclusive referências indiretas (categorias/membros/ordem). Diretório nacional compartilhado: somente competidores e entidades_tradicionalistas. Não confiar no tenant do cliente. Isolar salas Socket.IO por cancha.
- LGPD: idade na data de início do rodeio; menor de 18 exige responsável legal, CPF válido, aceite datado/versionado. Categoria etária exige nascimento. Cadastro turbo simplificado permitido apenas nos casos da SPEC; não inferir maioridade de dados ausentes. Sanitização pública por allowlist (nome de exibição, entidade, cidade/UF e ID); sem CPF, telefone, nascimento, email ou dados do responsável, inclusive em WebSocket/telão/overlay. Mascarar nome quando solicitado.
- PIN de 6 dígitos, hash bcrypt, verificação server-side e RBAC. Homologar volta, publicar força/final, revisar julgamento, acordo de racha, recibo de prêmio e exceção do pré-voo somente após autorização humana, registro de motivo e auditoria; nunca gravar PIN em texto, payload de sync ou log.
- Pix D+0 padrão, split na fonte, cartão online bloqueado em D-5 (data civil BRT); aceite digital versão/IP/hora, check-in na brete. Piso abatível e racha com centavos exatos. Sem hardcode por cliente.
- Pré-voo D-2: seis verificações, ensaio de cinco armadas em banco temporário isolado, limpeza sem violar append-only; bloquear início sem aprovação, salvo override PIN auditado. Não simular diagnóstico em produção.
- Regras esportivas paramétricas: armada positiva soma; negativa/falta/WO consome; repetição não consome. Ponteiro de membro persistido; forças sugeridas, não homologadas automaticamente; mata-mata todos erram repete; recompra conforme limites. Fila viva respeita posições travadas e descanso de competidor/cavalo compartilhado.
- LAN HTTPS via Caddy, PWA/Dexie; impressão via bridge HTTP/TCP 9100 ou spooler com fallback PDF, ESC/POS 58/80 mm; nunca expor PII na mídia. Delay anti-gafe, desfazer 5 s, exportação de contingência.
- Testar os 20 cenários da seção 10 nas respectivas etapas; caos obrigatório na etapa 6 (300 inscrições, 1.200 julgamentos, 2 canchas, 10 quedas, paridade 100%).

## Limites atuais — Etapa 1

Somente estrutura, schema, migration, cliente, contratos, seed e infraestrutura declarativa. Workspaces engines/thermal, API, Hub e web inicializados sem lógica ou serviços fictícios. Usar namespace @gestao-campeira conforme comando do solicitante. Seed local exclusivamente demonstrativo: 30 competidores, 6 menores, rodeio principal e rascunho D-2; inclui Individual além do Quarteto previsto na SPEC. Não usar dados, PINs ou senhas de demonstração em produção.

### Proteção adicional da revisão 2
- Proibido `INSERT OR REPLACE` / `UPDATE OR REPLACE` para registros operacionais protegidos. A migration rejeita colisões de chaves explicitamente, inclusive sem `recursive_triggers`.
- Identidades e vínculos de escopo de registros existentes não são transferíveis por atualização direta. Atores operacionais devem pertencer ao mesmo tenant.
- Para replays, consultar receipt e validar escopo/hash na transação; não depender de `ON CONFLICT DO NOTHING` em tabelas protegidas. Não retornar sucesso antes de confirmar a transação.
- `validation/run-gates.sh` usa banco descartável para repetir migration/seed e executar typecheck/test. Não iniciar a Etapa 2 sem os gates reais verdes.

### Revisão 3 — vínculos indiretos e baseline
- A volta ativa de uma cancha deve ser da própria cancha e do próprio rodeio; crédito de chuva só referencia rodeio do tenant e inscrição com o titular do crédito. Resgate de pré-fila referencia inscrição do mesmo tenant, rodeio, modalidade e categoria.
- Integrante com julgamento não pode ser removido, substituído ou transferido. A cadeia de supersessão só pode conectar versões da mesma tentativa, sem auto-referência nem ciclos; vínculos registrados são imutáveis. A correção legítima deve, na mesma transação, inativar a versão antiga, inserir a nova e estabelecer o vínculo auditado.
- `validation/prepare-baseline.sh <pasta-nova>` gera um candidato com Drizzle Kit real, compara a estrutura SQLite, preserva os triggers e roda a suíte independente. Não modifica a migration existente nem fabrica snapshots. O candidato requer validação LibSQL antes de adoção. O workflow `.github/workflows/etapa-1.yml` executa gates e publica evidências, sem deploy.

### Revisão 4 — consumo único e resgate único
- Crédito já utilizado não pode voltar a ficar disponível, mudar valor ou ser removido/substituído. Eventuais estornos futuros exigem operação explícita com rastreabilidade; não reativar o registro consumido.
- Pré-fila RESGATADA exige inscrição vinculada e vice-versa; não reabrir, substituir ou excluir o resgate concluído. Cancelamento antes do resgate permanece permitido.
- Seed repetido verifica a presença das identidades das fixtures, incluindo integrantes. Se parcial, falhar sem alterar o banco; não recriar dados silenciosamente.
