# SPEC_GESTAO_CAMPEIRA_v2.1.md — Master Blueprint de Engenharia (v2.1)

> **Documento Único de Arquitetura e Implementação para Execução Autônoma (Codex)**
> **Sistema:** GestãoCampeira — Plataforma Multi-Tenant, Multi-Cancha e Offline-First para Rodeios Campeiros
> **Versão:** 2.1 (Audit-Hardened — Produção de Campo, Liquidez, LGPD e Paridade de Banco)
> **Escopo v1.0:** Operação cirúrgica de **Tiro de Laço** (Individual, Dupla, Trio, Quarteto, Quinteto — Acumulativo por Forças e Eliminação Direta/Duelo) + **Vaca Parada**, com motor extensível (*Strategy Pattern*) pronto para Gineteada, Rédeas, Paleteada e Provas Cronometradas na v2.

---

## Changelog Arquitetural (v2.0 → v2.1 — Correções da Auditoria Sênior)

1. **Banco Unificado (1 Único Schema Drizzle):** Substituição da arquitetura mista (SQLite local + PostgreSQL nuvem) por **LibSQL / SQLite WAL em ambos os ambientes** (`@libsql/client` + `drizzle-orm/sqlite-core`), eliminando 100% das divergências de dialeto, serialização de datas/JSON e bugs de sincronização.
2. **Modo Turbo de Balcão (< 20s) + Pré-Fila por QR Code:** Novo fluxo `/r/[slug]/pre-fila` onde o competidor preenche os dados na fila do parque e gera um **código curto de 4 caracteres**, resgatado em um clique na secretaria.
3. **Blindagem de Liquidez e Anti-Chargeback:** **Pix D+0** como método padrão com split na fonte, bloqueio automático de cartão de crédito em **D-5** antes da abertura do rodeio, registro de aceite digital (IP/timestamp) e carimbo de presença na cancha (`check_in_cancha_em`).
4. **Homologação Humana por PIN:** O software calcula e sugere forças/vencedores, mas exige verificação server-side do **PIN do Diretor Campeiro / Juiz Chefe** para homologar voltas, publicar finais ou liberar recibos de prêmio.
5. **LGPD por Design para Menores (Art. 14):** Consentimento obrigatório de responsável legal (nome + CPF + aceite) para inscritos com menos de 18 anos na data do evento e sanitização estrita de DTOs públicos (zero vazamento de CPF, telefone ou nascimento em `/publico`, `/telao` e `/overlay`).
6. **Autodiagnóstico Pré-Voo (D-2):** Checklist técnico automatizado obrigatório antes de virar o rodeio para `EM_ANDAMENTO`, incluindo modo ensaio com limpeza automática de dados fictícios.
7. **Teste de Caos de Paridade:** Novo teste automatizado obrigatório na Etapa 6 simulando 300 inscrições, 1.200 julgamentos em 2 canchas e 10 quedas de rede, validando 100% de paridade entre Hub LAN e Nuvem.

---

## 0. Protocolo de Execução para o Agente de Código (LEITURA OBRIGATÓRIA)

Você é o engenheiro principal construindo o **GestãoCampeira** do zero a partir deste blueprint. Cumpra rigorosamente cada regra abaixo:

1. **Idioma e Terminologia de Domínio:** Toda UI, mensagens de erro, comprovantes ESC/POS, súmulas PDF e dados de seed devem estar em **Português do Brasil (pt-BR)** usando a terminologia autêntica do tradicionalismo gaúcho e rodeios campeiros (armada, brete, mangueira, cancha, força, mata-mata, duelo, racha, recompra, porteira aberta, patrão, capataz, prenda, piá, guri, piazito, prendinha, CTG, piquete). Os identificadores de código, tabelas e endpoints seguem exatamente os nomes deste documento.
2. **Zero Stubs / Zero Atalhos:** Proibido deixar `// TODO`, validações omitidas ou mocks silenciosos em regras de negócio. Toda regra das Seções 5, 6, 7 e 10 deve ser implementada integralmente e coberta por testes reais.
3. **Execução Estrita por Etapas:** Siga rigorosamente a ordem da **Seção 12 (Etapas 1 a 6)**. Só avance após aprovação de `pnpm typecheck` e `pnpm test` na etapa corrente.
4. **Invariantes Inegociáveis:**
   * **Um Único Schema Drizzle:** Tanto `apps/api` (Nuvem — Turso / `sqld` / LibSQL) quanto `apps/hub-lan` (Notebook da Secretaria — arquivo local `file:./data/hub-lan.db` em modo WAL) importam **exatamente o mesmo** `packages/db/src/schema.ts`.
   * **Single-Writer por Domínio:** Pré-evento na Nuvem escreve cadastros, pré-filas e inscrições online (`ON-`). Durante o evento, o Hub LAN é autoridade única de escrita para `julgamentos`, `ordem_chamada`, `voltas_baterias` e inscrições presenciais (`SEC-`), enviando stream append-only de eventos para a Nuvem (espelho de leitura).
   * **Idempotência Universal:** Toda mutação carrega `client_mutation_id` (UUIDv7). Reenvios nunca duplicam armadas, inscrições, movimentações de caixa ou webhooks de pagamento.
   * **Append-Only + Auditoria Imutável:** Nunca execute `DELETE` físico em `julgamentos`, `inscricoes`, `transacoes_financeiras` ou `audit_logs`. Correções criam versão substituta (`is_superseded = 1` no anterior) + registro em `audit_logs`.
   * **Moeda em Centavos (`INTEGER`):** Zero `REAL` ou `float` para valores financeiros.
   * **Zero PII em Rotas Públicas:** Nenhum endpoint sob `/publico/*`, `/telao/*` ou `/overlay/*` pode retornar `cpf`, `telefone_whatsapp`, `data_nascimento`, `email` ou `responsavel_legal_cpf`.
   * **Isolamento Multi-Tenant:** Toda query operacional filtra obrigatoriamente por `tenant_id` via contexto autenticado, exceto buscas explícitas no diretório nacional compartilhado (`competidores`, `entidades_tradicionalistas`).

---

## 1. Registros de Decisão Arquitetural (ADRs)

| ADR | Decisão Arquitetural | Risco Eliminado |
| :--- | :--- | :--- |
| **ADR-01** | **LibSQL / SQLite WAL unificado** (`drizzle-orm/sqlite-core`) na Nuvem e no Hub LAN | Elimina Docker/WSL2 no notebook da secretaria e extingue divergências de dialeto SQLite vs. Postgres em código gerado por IA. |
| **ADR-02** | **Sincronização Single-Writer (Event Stream)** | Elimina conflitos distribuídos complexos. Nuvem escreve pré-evento (`ON-`); Hub LAN escreve cancha e balcão (`SEC-`) e envia stream idempotente. |
| **ADR-03** | **Local Print Bridge HTTP → TCP:9100 / Spooler OS** | Substitui WebUSB/WebSerial (bloqueados por browsers em LAN), garantindo impressão térmica 58/80mm estável com fallback PDF A4. |
| **ADR-04** | **HTTPS Local na LAN (Caddy Reverse Proxy)** | Garante *Secure Context* nos tablets para PWA (Service Worker), IndexedDB, Web Audio API e Vibração. |
| **ADR-05** | **Multi-Cancha + Ponteiro de Membro na Equipe** | Suporta Cancha 1, Cancha 2 e Vaca Parada simultâneas e retoma exatamente do 3º laçador de um quarteto após F5 ou queda de luz. |
| **ADR-06** | **Fila Viva com Porteira Aberta (`insertIntoLiveQueue`)** | Encaixa inscrições presenciais durante a Volta 1 respeitando descanso do cavalo sem embaralhar a brete. |
| **ADR-07** | **Modo Turbo de Balcão + Pré-Fila por QR Code (4 dígitos)** | Reduz o tempo médio de matrícula presencial no pico das 8h de sábado para **< 20 segundos**, evitando colapso da secretaria. |
| **ADR-08** | **Trava de Liquidez (Pix D+0 + Corte de Cartão em D-5)** | Garante 100% do dinheiro na conta do CTG antes de pagar os prêmios no domingo às 18h e gera lastro probatório anti-chargeback. |
| **ADR-09** | **Homologação Humana por PIN Server-Side** | Separa juridicamente o software (ferramenta de cálculo) da comissão julgadora (autoridade esportiva soberana). |
| **ADR-10** | **LGPD por Design para Menores (Art. 14)** | Bloqueia inscrição de menor de 18 anos sem CPF/aceite do responsável legal e aplica mascaramento opcional em placares públicos. |
| **ADR-11** | **Autodiagnóstico Pré-Voo (D-2)** | Impede estreia sem testar impressora, tablets, LAN e fluxo de volta na quinta-feira, reduzindo colapso de suporte no fim de semana. |
| **ADR-12** | **Escopo Cirúrgico v1 + Customização Apenas por Parâmetro** | Bloqueia *hardcode* de regras de cliente-âncora; preserva o modelo SaaS multi-tenant com motor `EvaluationEngine` extensível para v2. |

---

## 2. Stack Tecnológica e Estrutura do Monorepo

### 2.1 Stack Fixada
* **Runtime & Linguagem:** Node.js 22 LTS + TypeScript 5.6+ (`"strict": true`, `"noUncheckedIndexedAccess": true`).
* **Monorepo:** `pnpm` 9+ + `Turborepo`.
* **Banco Unificado (`packages/db`):** `@libsql/client` + `drizzle-orm/sqlite-core` + `drizzle-kit` (SQLite WAL local no Hub LAN e Turso/LibSQL `sqld` na Nuvem — **100% o mesmo schema e migrations**).
* **Cloud API (`apps/api`):** Fastify 5 + Socket.IO 4 + Zod + `@fastify/jwt` + `bcryptjs`.
* **Field Hub LAN (`apps/hub-lan`):** Fastify 5 + Socket.IO 4 + `@libsql/client` (`file:./data/hub-lan.db`, `PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL; PRAGMA foreign_keys = ON;`) + Local Print Bridge (`TCP:9100` / Spooler).
* **Frontend / PWA (`apps/web`):** Next.js 15 (App Router) + React 19 + Tailwind CSS 3.4+ + Lucide Icons + **Dexie.js 4** (IndexedDB offline) + Socket.IO Client + `@react-pdf/renderer`.
* **Testes:** Vitest (unitários, integração e **Teste de Caos**) + Playwright (E2E multi-cancha + offline).

### 2.2 Árvore de Diretórios

```text
gestao-campeira/
├── package.json
├── pnpm-workspace.yaml
├── turbo.json
├── .env.example
├── apps/
│   ├── api/                         # Cloud API (LibSQL/Turso + Multi-tenant + Webhooks + Sync Receiver)
│   │   ├── src/
│   │   │   ├── server.ts
│   │   │   ├── config/env.ts
│   │   │   ├── plugins/             # auth, tenant-guard, rbac, pin-verifier, error-handler
│   │   │   ├── adapters/            # PaymentGatewayAdapter (Sandbox, Asaas) + ErpWebhookAdapter
│   │   │   ├── modules/             # auth, rodeios, preflight, canchas, modalidades, competidores, pre-fila, inscricoes, cancha-ops, financeiro, midia, relatorios, sync
│   │   │   └── realtime/            # Socket.IO multi-cancha rooms
│   │   └── test/
│   ├── hub-lan/                     # Executável leve para secretaria (Node + LibSQL WAL — ZERO DOCKER)
│   │   ├── src/
│   │   │   ├── index.ts             # Fastify + Socket.IO LAN + Sync Worker -> Cloud
│   │   │   ├── store/event-store.ts # Event Store + Snapshot + Outbox (mesmo schema packages/db)
│   │   │   ├── projection/state.ts  # Projeção determinística via packages/engines
│   │   │   └── print/bridge.ts      # Envio ESC/POS TCP:9100 / Spooler + Preview
│   │   └── test/
│   │       └── chaos-parity.test.ts # Teste de caos obrigatório (300 inscrições, 1.200 armadas, 10 quedas)
│   └── web/                         # Next.js 15 PWA (Conecta na Cloud API ou Hub LAN)
│       ├── public/manifest.json
│       └── src/
│           ├── lib/
│           │   ├── offline-db.ts    # Dexie.js (Snapshot + local_outbox + retry exponencial)
│           │   ├── audio-haptics.ts # Web Audio API + navigator.vibrate
│           │   ├── socket.ts
│           │   └── api-client.ts
│           ├── components/          # UI kit + High-Contrast Daylight + PIN Confirmation Modal
│           └── app/
│               ├── (backoffice)/painel/                 # Patronagem, Canchas, Auditoria, Racha, Caixa
│               ├── (backoffice)/painel/pre-voo/         # Autodiagnóstico D-2 + Modo Ensaio
│               ├── (cancha)/jurado/[canchaId]/          # Terminal do Jurado (Offline-First + Áudio/Vibração)
│               ├── (cancha)/narrador/[canchaId]/        # Cockpit do Narrador + Botão de Pânico
│               ├── (cancha)/secretaria/                 # Modo Turbo (<20s) + Resgate Pré-Fila + Caixa + ESC/POS
│               ├── (midia)/telao/[rodeioId]/[canchaId]/
│               ├── (midia)/overlay/[rodeioId]/[canchaId]/
│               └── (publico)/r/[slug]/                  # Placar QR, Checkout Pix D+0, /pre-fila
├── packages/
│   ├── contracts/                   # Zod schemas, LGPD Public DTO Sanitizers, Sync envelopes
│   ├── db/                          # ÚNICO Drizzle schema (sqlite-core), migrations SQL, client factory e seed
│   ├── engines/                     # Motores puros (Laço, Duelo, Vaca Parada, Fila Viva, Split/D-5, LGPD)
│   └── thermal/                     # Geradores ESC/POS 58/80mm (Inscrição, Pré-Fila, Prêmio, Caixa, Teste Pré-Voo)
└── infra/
    ├── Caddyfile.lan                # HTTPS local (Secure Context para PWA/Tablets)
    └── docker-compose.cloud.yml     # Produção em nuvem (sqld/LibSQL + API + Web)
```

### 2.3 Variáveis de Ambiente (`.env.example`)

```env
NODE_ENV=development
PORT=3333
WEB_ORIGIN=http://localhost:3000

# Banco Unificado LibSQL (Dev local: file:./data/cloud.db | Prod: libsql://seu-banco.turso.io)
DATABASE_URL=file:./data/cloud.db
DATABASE_AUTH_TOKEN=

# Segurança & Autenticação
JWT_SECRET=trocar_em_producao_minimo_32_caracteres_seguros
HUB_SYNC_TOKEN=token_compartilhado_hub_lan_cloud

# Hub LAN (apps/hub-lan)
HUB_PORT=3444
HUB_DATABASE_URL=file:./data/hub-lan.db
CLOUD_API_URL=http://localhost:3333
SYNC_PUSH_INTERVAL_MS=2500
PRINTER_MODE=PREVIEW_ONLY          # TCP | SPOOLER | PREVIEW_ONLY
PRINTER_TCP_HOST=192.168.1.200
PRINTER_TCP_PORT=9100
PRINTER_WIDTH_MM=80                # 58 ou 80

# Pagamentos (SANDBOX | ASAAS)
PAYMENT_PROVIDER=SANDBOX
ASAAS_API_KEY=
ASAAS_WEBHOOK_TOKEN=
PLATFORM_DEFAULT_SPLIT_BPS=400     # 4.00%
CARD_CUTOFF_DEFAULT_DAYS=5         # Fecha cartão 5 dias antes do início do rodeio

# Integração ERP anual (ex: GestãoCTG)
EXTERNAL_ERP_WEBHOOK_URL=
EXTERNAL_ERP_WEBHOOK_SECRET=
```

---

## 3. Topologia Híbrida Single-Writer & Paridade Determinística

```text
[ NUVEM — LibSQL / Turso (Pré-Evento, Pré-Fila QR, Checkout Pix D+0, Portal Público) ]
   ├── apps/api (Cloud) — Autoridade de: Tenants, Rodeios, Competidores, Pré-Filas, Inscrições Online (ON-)
   └── Espelho de Leitura ao Vivo (/r/[slug]) — DTOs 100% sanitizados (Zero PII)
                           ▲
                           │ 1. Pull Snapshot (pré-abertura após Pré-Voo D-2 aprovado)
                           │ 2. Push Stream Append-Only (a cada 2.5s quando houver 4G/Starlink)
                           ▼
[ PARQUE DE RODEIO — Wi-Fi Dedicado + Caddy HTTPS Local ]
   ├── apps/hub-lan (Notebook Secretaria — Node.js + LibSQL WAL — ZERO DOCKER)
   │    ├── MESMO schema Drizzle de packages/db (paridade estrutural 100%)
   │    ├── Autoridade Única na Cancha: Julgamentos, Brete, Voltas, Balcão Turbo (SEC-)
   │    ├── Broadcast Socket.IO LAN (< 30ms) + Delay Anti-Gafe para Mídia
   │    └── Local Print Bridge → Impressora Térmica TCP:9100 / Spooler
   ├── Tablets dos Jurados (PWA HTTPS + Dexie IndexedDB + Áudio/Vibração)
   ├── Cockpits dos Narradores (1 por Cancha + Botão de Pânico PDF/CSV)
   ├── Balcões da Secretaria (Modo Turbo < 20s + Resgate Pré-Fila 4 dígitos)
   └── Telões LED + OBS Overlays (1 URL por Cancha)
```

### 3.1 Contrato de Eventos (`CanchaEventEnvelope`)

```typescript
export type CanchaEventType =
  | 'INSCRICAO_PRESENCIAL_CRIADA'
  | 'PRE_FILA_RESGATADA'
  | 'RECOMPRA_CRIADA'
  | 'CHECKIN_CANCHA_REGISTRADO'
  | 'CAIXA_MOVIMENTO_REGISTRADO'
  | 'ORDEM_VOLTA_GERADA'
  | 'INSCRICAO_ENCAIXADA_FILA_VIVA'
  | 'BRETE_PONTEIRO_ATUALIZADO'
  | 'INSCRICAO_PULADA_FILA'
  | 'JULGAMENTO_REGISTRADO'
  | 'JULGAMENTO_DESFEITO'
  | 'JULGAMENTO_REVISADO'
  | 'VOLTA_HOMOLOGADA_PIN'
  | 'FORCA_ENCERRADA_RACHA_PIN';

export interface CanchaEventEnvelope {
  client_mutation_id: string;    // UUIDv7 (chave única de idempotência)
  seq?: number;                  // AUTOINCREMENT no local_event_store do Hub LAN
  device_id: string;
  tenant_id: string;
  rodeio_id: string;
  cancha_id?: string;
  event_type: CanchaEventType;
  actor_user_id: string;
  occurred_at: string;           // ISO-8601 UTC
  payload: Record<string, unknown>;
}
```

### 3.2 Garantias de Resiliência
1. **Pragmas Obrigatórios na Abertura de Conexão Local (`packages/db/src/client.ts`):**
   ```sql
   PRAGMA journal_mode = WAL;
   PRAGMA synchronous = FULL;
   PRAGMA foreign_keys = ON;
   PRAGMA busy_timeout = 5000;
   ```
2. **Tablet sem Wi-Fi:** Escreve no Dexie (`local_outbox`), atualiza a tela otimistamente com feedback tátil/sonoro e drena a fila em ordem cronológica assim que reconecta.
3. **Conflito de Dois Tablets na Mesma Armada:** Mantém o primeiro registro ativo, grava o segundo com `is_superseded = 1, conflict_review_required = 1` e emite alerta visual/sonoro no painel do `JUIZ_CHEFE` sem interromper a fila.
4. **Modo Ensaio Pré-Voo Isolado:** Registros criados durante o Autodiagnóstico D-2 carregam flag `is_simulacao = 1` (ou rodam em banco temporário de ensaio) e são expurgados automaticamente ao finalizar o diagnóstico antes da abertura oficial.

---

## 4. Schema Único do Banco de Dados (LibSQL / SQLite — `packages/db`)

**Regra de Ouro:** Este DDL é 100% compatível com SQLite 3 / LibSQL / Turso e deve ser declarado uma única vez em `packages/db/src/schema.ts` usando `drizzle-orm/sqlite-core`. Todas as datas são `TEXT` ISO-8601 UTC (`YYYY-MM-DDTHH:mm:ss.sssZ`), UUIDs são `TEXT` (UUIDv7 gerado na aplicação), booleanos são `INTEGER` (`0`/`1`) e JSONs são `TEXT` validados por Zod.

```sql
PRAGMA foreign_keys = ON;

-- ============================================================================
-- 1. MULTI-TENANCY, COBRANÇA E USUÁRIOS
-- ============================================================================
CREATE TABLE tenants (
  id TEXT PRIMARY KEY,
  nome_entidade TEXT NOT NULL,
  slug TEXT NOT NULL UNIQUE,
  cnpj TEXT, -- Opcional para piquetes informais (operam em PACOTE_EVENTO)
  regiao_tradicionalista TEXT,
  cidade TEXT NOT NULL,
  uf TEXT NOT NULL CHECK (length(uf) = 2),
  modelo_cobranca_padrao TEXT NOT NULL DEFAULT 'SPLIT_COM_PISO'
    CHECK (modelo_cobranca_padrao IN ('SPLIT_COM_PISO', 'PACOTE_EVENTO', 'CORTESIA')),
  piso_minimo_rodeio_centavos INTEGER NOT NULL DEFAULT 40000,
  gateway_provider TEXT NOT NULL DEFAULT 'SANDBOX',
  gateway_subaccount_id TEXT,
  kyc_subconta_aprovado INTEGER NOT NULL DEFAULT 0 CHECK (kyc_subconta_aprovado IN (0, 1)),
  taxa_split_padrao_bps INTEGER NOT NULL DEFAULT 400,
  repassar_taxa_competidor INTEGER NOT NULL DEFAULT 1 CHECK (repassar_taxa_competidor IN (0, 1)),
  webhook_erp_url TEXT,
  ativo INTEGER NOT NULL DEFAULT 1 CHECK (ativo IN (0, 1)),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE usuarios (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  nome TEXT NOT NULL,
  email TEXT,
  pin_cancha_hash TEXT, -- Hash bcrypt do PIN de 6 dígitos (login rápido + assinatura de homologação)
  password_hash TEXT,
  role TEXT NOT NULL CHECK (role IN (
    'SUPER_ADMIN', 'PATRAO', 'DIRETOR_CAMPEIRO', 'TESOUREIRO',
    'SECRETARIA', 'JUIZ_CHEFE', 'JUIZ', 'NARRADOR', 'MIDIA'
  )),
  ativo INTEGER NOT NULL DEFAULT 1 CHECK (ativo IN (0, 1)),
  created_at TEXT NOT NULL,
  UNIQUE (tenant_id, email)
);

-- ============================================================================
-- 2. DIRETÓRIO COMPARTILHADO + PRIVACIDADE LGPD DE MENORES (ART. 14)
-- ============================================================================
CREATE TABLE entidades_tradicionalistas (
  id TEXT PRIMARY KEY,
  nome TEXT NOT NULL,
  tipo TEXT NOT NULL DEFAULT 'CTG' CHECK (tipo IN ('CTG', 'PIQUETE', 'CABANA', 'DTG', 'PTG')),
  cidade TEXT NOT NULL,
  uf TEXT NOT NULL CHECK (length(uf) = 2),
  regiao_tradicionalista TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE competidores (
  id TEXT PRIMARY KEY,
  cpf TEXT NOT NULL UNIQUE, -- 11 dígitos numéricos; NUNCA expor em rotas públicas
  nome TEXT NOT NULL,
  apelido_cancha TEXT,
  data_nascimento TEXT,     -- YYYY-MM-DD (obrigatório em categorias por idade e validação menor de 18)
  genero TEXT CHECK (genero IN ('M', 'F')),
  cartao_tradicionalista TEXT,
  entidade_padrao_id TEXT REFERENCES entidades_tradicionalistas(id),
  telefone_whatsapp TEXT,
  cadastro_simplificado_turbo INTEGER NOT NULL DEFAULT 0 CHECK (cadastro_simplificado_turbo IN (0, 1)),

  -- Campos obrigatórios LGPD Art. 14 quando menor de 18 anos
  responsavel_legal_nome TEXT,
  responsavel_legal_cpf TEXT,
  responsavel_legal_telefone TEXT,
  consentimento_lgpd_em TEXT,
  consentimento_lgpd_versao TEXT,
  mascarar_nome_publico INTEGER NOT NULL DEFAULT 0 CHECK (mascarar_nome_publico IN (0, 1)), -- Ex: "Pedro H. S."

  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX idx_competidores_nome ON competidores(nome);

CREATE TABLE creditos_competidores (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  competidor_id TEXT NOT NULL REFERENCES competidores(id),
  rodeio_origem_id TEXT NOT NULL,
  valor_centavos INTEGER NOT NULL CHECK (valor_centavos > 0),
  utilizado INTEGER NOT NULL DEFAULT 0 CHECK (utilizado IN (0, 1)),
  utilizado_inscricao_id TEXT,
  motivo TEXT NOT NULL DEFAULT 'Adiamento/Cancelamento por condições climáticas',
  created_at TEXT NOT NULL
);

-- ============================================================================
-- 3. RODEIOS, AUTODIAGNÓSTICO PRÉ-VOO (D-2), CANCHAS E MODALIDADES
-- ============================================================================
CREATE TABLE rodeios (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  nome TEXT NOT NULL,
  slug TEXT NOT NULL UNIQUE,
  local_parque TEXT NOT NULL,
  cidade TEXT NOT NULL,
  uf TEXT NOT NULL CHECK (length(uf) = 2),
  data_inicio TEXT NOT NULL, -- YYYY-MM-DD
  data_fim TEXT NOT NULL,    -- YYYY-MM-DD
  regulamento_base TEXT NOT NULL DEFAULT 'MTG_RS',
  modelo_cobranca TEXT NOT NULL DEFAULT 'SPLIT_COM_PISO'
    CHECK (modelo_cobranca IN ('SPLIT_COM_PISO', 'PACOTE_EVENTO', 'CORTESIA')),
  piso_minimo_centavos INTEGER NOT NULL DEFAULT 40000,

  -- Travas de Liquidez Financeira (Anti-D+30 e Anti-Chargeback)
  aceitar_cartao_online INTEGER NOT NULL DEFAULT 1 CHECK (aceitar_cartao_online IN (0, 1)),
  cartao_cutoff_dias_antes INTEGER NOT NULL DEFAULT 5, -- Fecha cartão em D-5; depois só Pix D+0
  antecipacao_cartao_ativa INTEGER NOT NULL DEFAULT 1 CHECK (antecipacao_cartao_ativa IN (0, 1)),

  -- Trava Pré-Voo (D-2)
  preflight_aprovado_em TEXT,
  preflight_aprovado_por TEXT REFERENCES usuarios(id),

  status TEXT NOT NULL DEFAULT 'RASCUNHO'
    CHECK (status IN ('RASCUNHO', 'INSCRICOES_ABERTAS', 'EM_ANDAMENTO', 'ENCERRADO', 'CANCELADO_CHUVA', 'ARQUIVADO')),
  config_midia_json TEXT NOT NULL DEFAULT '{"intervaloRotacaoSegundos":10,"broadcastDelayMs":1500,"mostrarPatrocinadoresOverlay":true}',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE preflight_checklists (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  rodeio_id TEXT NOT NULL UNIQUE REFERENCES rodeios(id) ON DELETE CASCADE,
  check_banco_wal_ok INTEGER NOT NULL DEFAULT 0 CHECK (check_banco_wal_ok IN (0, 1)),
  check_https_lan_ok INTEGER NOT NULL DEFAULT 0 CHECK (check_https_lan_ok IN (0, 1)),
  check_impressora_ok INTEGER NOT NULL DEFAULT 0 CHECK (check_impressora_ok IN (0, 1)),
  check_tablet_jurado_ok INTEGER NOT NULL DEFAULT 0 CHECK (check_tablet_jurado_ok IN (0, 1)),
  check_ensaio_5_armadas_ok INTEGER NOT NULL DEFAULT 0 CHECK (check_ensaio_5_armadas_ok IN (0, 1)),
  check_contingencia_pdf_ok INTEGER NOT NULL DEFAULT 0 CHECK (check_contingencia_pdf_ok IN (0, 1)),
  detalhes_diagnostico_json TEXT NOT NULL DEFAULT '{}',
  executado_por TEXT REFERENCES usuarios(id),
  executado_em TEXT NOT NULL,
  aprovado INTEGER NOT NULL DEFAULT 0 CHECK (aprovado IN (0, 1))
);

CREATE TABLE canchas (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  rodeio_id TEXT NOT NULL REFERENCES rodeios(id) ON DELETE CASCADE,
  nome TEXT NOT NULL,
  codigo TEXT NOT NULL, -- C1, C2, VP
  volta_ativa_id TEXT,
  ativa INTEGER NOT NULL DEFAULT 1 CHECK (ativa IN (0, 1)),
  created_at TEXT NOT NULL,
  UNIQUE (rodeio_id, codigo)
);

CREATE TABLE modalidades (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  rodeio_id TEXT NOT NULL REFERENCES rodeios(id) ON DELETE CASCADE,
  cancha_padrao_id TEXT REFERENCES canchas(id),
  nome TEXT NOT NULL,
  tipo_motor TEXT NOT NULL CHECK (tipo_motor IN ('TIRO_DE_LACO', 'VACA_PARADA', 'GINETEADA', 'REDEAS', 'PALETEADA', 'TEMPO_DESTREZA')),
  modo_avaliacao TEXT NOT NULL DEFAULT 'ACUMULATIVO_FORCAS'
    CHECK (modo_avaliacao IN ('ACUMULATIVO_FORCAS', 'ELIMINACAO_DIRETA')),
  tamanho_equipe INTEGER NOT NULL DEFAULT 1 CHECK (tamanho_equipe BETWEEN 1 AND 10),
  valor_online_centavos INTEGER NOT NULL DEFAULT 0,
  valor_balcao_centavos INTEGER NOT NULL DEFAULT 0,
  valor_recompra_centavos INTEGER,
  permite_recompra INTEGER NOT NULL DEFAULT 0 CHECK (permite_recompra IN (0, 1)),
  max_recompras INTEGER NOT NULL DEFAULT 0,
  permite_inscricao_porteira_aberta INTEGER NOT NULL DEFAULT 1 CHECK (permite_inscricao_porteira_aberta IN (0, 1)),
  intervalo_minimo_descanso INTEGER NOT NULL DEFAULT 8,
  porteira_fechada_em TEXT,
  ordem_exibicao INTEGER NOT NULL DEFAULT 0,
  config_regras_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE categorias (
  id TEXT PRIMARY KEY,
  modalidade_id TEXT NOT NULL REFERENCES modalidades(id) ON DELETE CASCADE,
  nome TEXT NOT NULL,
  idade_min INTEGER,
  idade_max INTEGER,
  genero TEXT CHECK (genero IN ('M', 'F')),
  exige_responsavel_menor INTEGER NOT NULL DEFAULT 0 CHECK (exige_responsavel_menor IN (0, 1)),
  distancia_raia_metros REAL,
  valor_override_centavos INTEGER
);

-- ============================================================================
-- 4. PRÉ-FILA QR CODE (RESGATE < 20s) + INSCRIÇÕES + CAVALO COMPARTILHADO
-- ============================================================================
CREATE TABLE pre_inscricoes_fila (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  rodeio_id TEXT NOT NULL REFERENCES rodeios(id) ON DELETE CASCADE,
  modalidade_id TEXT NOT NULL REFERENCES modalidades(id) ON DELETE CASCADE,
  categoria_id TEXT REFERENCES categorias(id),
  codigo_curto TEXT NOT NULL, -- 4 caracteres sem ambiguidade (ex: A7K2, 4892) para ditar no balcão
  payload_membros_json TEXT NOT NULL, -- CPFs, nomes, entidades, responsável legal se menor, cavalo compartilhado
  status TEXT NOT NULL DEFAULT 'AGUARDANDO_BALCAO'
    CHECK (status IN ('AGUARDANDO_BALCAO', 'RESGATADA', 'EXPIRADA', 'CANCELADA')),
  inscricao_gerada_id TEXT,
  expira_em TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE (rodeio_id, codigo_curto)
);
CREATE INDEX idx_prefila_codigo ON pre_inscricoes_fila(rodeio_id, codigo_curto);

CREATE TABLE inscricoes (
  id TEXT PRIMARY KEY,
  client_mutation_id TEXT UNIQUE,
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  rodeio_id TEXT NOT NULL REFERENCES rodeios(id) ON DELETE CASCADE,
  modalidade_id TEXT NOT NULL REFERENCES modalidades(id) ON DELETE CASCADE,
  categoria_id TEXT REFERENCES categorias(id),
  codigo_formacao TEXT NOT NULL, -- ON-0001 (Nuvem) ou SEC-0001 (Balcão)
  nome_equipe TEXT,
  entidade_representada_id TEXT REFERENCES entidades_tradicionalistas(id),
  is_recompra INTEGER NOT NULL DEFAULT 0 CHECK (is_recompra IN (0, 1)),
  inscricao_origem_id TEXT REFERENCES inscricoes(id),
  modo_turbo INTEGER NOT NULL DEFAULT 0 CHECK (modo_turbo IN (0, 1)),
  status_pagamento TEXT NOT NULL DEFAULT 'PENDENTE'
    CHECK (status_pagamento IN ('PENDENTE', 'PAGO', 'PARCIAL', 'CANCELADO', 'ESTORNADO', 'CONVERTIDO_CREDITO')),
  valor_devido_centavos INTEGER NOT NULL,
  valor_pago_centavos INTEGER NOT NULL DEFAULT 0,
  forca_atribuida TEXT,
  eliminado INTEGER NOT NULL DEFAULT 0 CHECK (eliminado IN (0, 1)),

  -- Lastro Probatório Anti-Chargeback & Presença na Cancha
  termo_aceite_versao TEXT,
  termo_aceite_em TEXT,
  termo_aceite_ip TEXT,
  check_in_cancha_em TEXT,

  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (modalidade_id, codigo_formacao)
);

CREATE TABLE inscricao_membros (
  id TEXT PRIMARY KEY,
  inscricao_id TEXT NOT NULL REFERENCES inscricoes(id) ON DELETE CASCADE,
  competidor_id TEXT NOT NULL REFERENCES competidores(id),
  ordem_na_equipe INTEGER NOT NULL DEFAULT 1,
  nome_cavalo_opcional TEXT,
  chave_cavalo_compartilhado TEXT, -- Trava descanso entre laçadores distintos usando o mesmo cavalo
  UNIQUE (inscricao_id, competidor_id)
);
CREATE INDEX idx_membros_competidor ON inscricao_membros(competidor_id);
CREATE INDEX idx_membros_cavalo_comp ON inscricao_membros(chave_cavalo_compartilhado);

-- ============================================================================
-- 5. EXECUÇÃO MULTI-CANCHA: VOLTAS, ORDEM COM PONTEIRO DE MEMBRO E JULGAMENTOS
-- ============================================================================
CREATE TABLE voltas_baterias (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  modalidade_id TEXT NOT NULL REFERENCES modalidades(id) ON DELETE CASCADE,
  cancha_id TEXT NOT NULL REFERENCES canchas(id),
  numero_volta INTEGER NOT NULL,
  fase TEXT NOT NULL DEFAULT 'CLASSIFICATORIA'
    CHECK (fase IN ('CLASSIFICATORIA', 'FORCA_FINAL', 'MATA_MATA', 'DESEMPATE')),
  forca TEXT,
  comprimento_raia_metros REAL,
  status TEXT NOT NULL DEFAULT 'PENDENTE'
    CHECK (status IN ('PENDENTE', 'EM_ANDAMENTO', 'PAUSADA', 'ENCERRADA', 'HOMOLOGADA')),
  encerrado_por_acordo_racha INTEGER NOT NULL DEFAULT 0 CHECK (encerrado_por_acordo_racha IN (0, 1)),
  seed_sorteio INTEGER NOT NULL DEFAULT 1,
  iniciada_em TEXT,
  encerrada_em TEXT,
  homologada_por TEXT REFERENCES usuarios(id),
  homologada_por_pin_em TEXT, -- Carimbo obrigatório da assinatura humana via PIN
  created_at TEXT NOT NULL
);

CREATE TABLE ordem_chamada (
  id TEXT PRIMARY KEY,
  volta_id TEXT NOT NULL REFERENCES voltas_baterias(id) ON DELETE CASCADE,
  inscricao_id TEXT NOT NULL REFERENCES inscricoes(id) ON DELETE CASCADE,
  posicao INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'AGUARDANDO'
    CHECK (status IN ('AGUARDANDO', 'NA_BRETE', 'CONCLUIDO', 'PULADO')),
  ordem_membro_atual INTEGER NOT NULL DEFAULT 1,
  competidor_atual_id TEXT REFERENCES competidores(id),
  inserido_porteira_aberta INTEGER NOT NULL DEFAULT 0 CHECK (inserido_porteira_aberta IN (0, 1)),
  chamado_em TEXT,
  concluido_em TEXT,
  UNIQUE (volta_id, inscricao_id),
  UNIQUE (volta_id, posicao)
);
CREATE INDEX idx_ordem_volta_pos ON ordem_chamada(volta_id, posicao);

CREATE TABLE julgamentos (
  id TEXT PRIMARY KEY,
  client_mutation_id TEXT NOT NULL UNIQUE,
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  rodeio_id TEXT NOT NULL REFERENCES rodeios(id) ON DELETE CASCADE,
  cancha_id TEXT NOT NULL REFERENCES canchas(id),
  volta_id TEXT NOT NULL REFERENCES voltas_baterias(id) ON DELETE CASCADE,
  inscricao_id TEXT NOT NULL REFERENCES inscricoes(id) ON DELETE CASCADE,
  competidor_id TEXT NOT NULL REFERENCES competidores(id),
  numero_tentativa INTEGER NOT NULL DEFAULT 1,

  resultado_binario TEXT CHECK (resultado_binario IN ('POSITIVA', 'NEGATIVA', 'REPETICAO', 'FALTA', 'WO')),
  notas_payload_json TEXT,
  nota_calculada REAL,
  tempo_bruto_ms INTEGER,
  penalidade_ms INTEGER DEFAULT 0,
  tempo_liquido_ms INTEGER,

  desclassificado INTEGER NOT NULL DEFAULT 0 CHECK (desclassificado IN (0, 1)),
  observacao TEXT,

  is_superseded INTEGER NOT NULL DEFAULT 0 CHECK (is_superseded IN (0, 1)),
  superseded_by TEXT REFERENCES julgamentos(id),
  conflict_review_required INTEGER NOT NULL DEFAULT 0 CHECK (conflict_review_required IN (0, 1)),

  juiz_id TEXT REFERENCES usuarios(id),
  device_id TEXT NOT NULL,
  hub_event_seq INTEGER,
  occurred_at TEXT NOT NULL,
  synced_at TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX idx_julgamentos_ativos ON julgamentos(volta_id, inscricao_id, is_superseded);

CREATE TABLE premiacoes_homologadas (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  rodeio_id TEXT NOT NULL REFERENCES rodeios(id) ON DELETE CASCADE,
  modalidade_id TEXT NOT NULL REFERENCES modalidades(id) ON DELETE CASCADE,
  forca TEXT,
  inscricao_id TEXT NOT NULL REFERENCES inscricoes(id),
  colocacao INTEGER NOT NULL,
  por_acordo_racha INTEGER NOT NULL DEFAULT 0 CHECK (por_acordo_racha IN (0, 1)),
  valor_premio_centavos INTEGER NOT NULL DEFAULT 0,
  homologado_por TEXT NOT NULL REFERENCES usuarios(id),
  homologado_por_pin_em TEXT NOT NULL,
  pago INTEGER NOT NULL DEFAULT 0 CHECK (pago IN (0, 1)),
  pago_em TEXT,
  recibo_codigo TEXT UNIQUE,
  created_at TEXT NOT NULL
);

-- ============================================================================
-- 6. CAIXA, TRANSAÇÕES, PATROCINADORES, AUDITORIA, EVENT STORE & SYNC
-- ============================================================================
CREATE TABLE sessoes_caixa (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  rodeio_id TEXT NOT NULL REFERENCES rodeios(id) ON DELETE CASCADE,
  operador_id TEXT NOT NULL REFERENCES usuarios(id),
  saldo_inicial_centavos INTEGER NOT NULL DEFAULT 0,
  saldo_declarado_fechamento_centavos INTEGER,
  aberto_em TEXT NOT NULL,
  fechado_em TEXT
);

CREATE TABLE transacoes_financeiras (
  id TEXT PRIMARY KEY,
  client_mutation_id TEXT NOT NULL UNIQUE,
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  rodeio_id TEXT NOT NULL REFERENCES rodeios(id) ON DELETE CASCADE,
  inscricao_id TEXT REFERENCES inscricoes(id),
  sessao_caixa_id TEXT REFERENCES sessoes_caixa(id),
  tipo TEXT NOT NULL CHECK (tipo IN ('INSCRICAO', 'RECOMPRA', 'PREMIO_PAGO', 'PATROCINIO', 'ESTORNO', 'CREDITO_CHUVA')),
  origem TEXT NOT NULL CHECK (origem IN ('ONLINE', 'SECRETARIA')),
  metodo TEXT NOT NULL CHECK (metodo IN ('PIX', 'CARTAO_CREDITO', 'CARTAO_DEBITO', 'DINHEIRO', 'CREDITO')),
  valor_bruto_centavos INTEGER NOT NULL,
  taxa_plataforma_centavos INTEGER NOT NULL DEFAULT 0,
  taxa_gateway_centavos INTEGER NOT NULL DEFAULT 0,
  valor_liquido_ctg_centavos INTEGER NOT NULL,
  gateway_payment_id TEXT UNIQUE,
  status TEXT NOT NULL DEFAULT 'PENDENTE'
    CHECK (status IN ('PENDENTE', 'PAGO', 'PARCIAL', 'CANCELADO', 'ESTORNADO', 'CONVERTIDO_CREDITO')),
  operador_id TEXT REFERENCES usuarios(id),
  created_at TEXT NOT NULL
);

CREATE TABLE patrocinadores_midia (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  rodeio_id TEXT NOT NULL REFERENCES rodeios(id) ON DELETE CASCADE,
  nome_empresa TEXT NOT NULL,
  cota TEXT NOT NULL DEFAULT 'APOIO' CHECK (cota IN ('MASTER', 'OURO', 'PRATA', 'APOIO')),
  logo_url TEXT NOT NULL,
  banner_telao_url TEXT,
  peso_rotacao INTEGER NOT NULL DEFAULT 1,
  exibir_telao INTEGER NOT NULL DEFAULT 1 CHECK (exibir_telao IN (0, 1)),
  exibir_overlay INTEGER NOT NULL DEFAULT 1 CHECK (exibir_overlay IN (0, 1)),
  exibir_mobile INTEGER NOT NULL DEFAULT 1 CHECK (exibir_mobile IN (0, 1)),
  valor_cota_centavos INTEGER NOT NULL DEFAULT 0,
  ativo INTEGER NOT NULL DEFAULT 1 CHECK (ativo IN (0, 1))
);

CREATE TABLE audit_logs (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  rodeio_id TEXT NOT NULL REFERENCES rodeios(id) ON DELETE CASCADE,
  entidade_alvo TEXT NOT NULL,
  registro_id TEXT NOT NULL,
  acao TEXT NOT NULL,
  usuario_id TEXT NOT NULL REFERENCES usuarios(id),
  pin_verificado INTEGER NOT NULL DEFAULT 0 CHECK (pin_verificado IN (0, 1)),
  valor_anterior_json TEXT,
  valor_novo_json TEXT,
  motivo TEXT NOT NULL,
  device_id TEXT,
  created_at TEXT NOT NULL
);

-- Event Store / Outbox do Hub LAN (enviado sequencialmente à Nuvem)
CREATE TABLE local_event_store (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  client_mutation_id TEXT NOT NULL UNIQUE,
  rodeio_id TEXT NOT NULL,
  cancha_id TEXT,
  event_type TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  sync_status TEXT NOT NULL DEFAULT 'PENDING' CHECK (sync_status IN ('PENDING', 'SENT', 'FAILED')),
  attempts INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  occurred_at TEXT NOT NULL,
  sent_at TEXT
);

-- Registro de idempotência na Nuvem para eventos recebidos do Hub LAN
CREATE TABLE hub_sync_receipts (
  client_mutation_id TEXT PRIMARY KEY,
  rodeio_id TEXT NOT NULL REFERENCES rodeios(id) ON DELETE CASCADE,
  hub_seq INTEGER NOT NULL,
  event_type TEXT NOT NULL,
  received_at TEXT NOT NULL
);
```

---

## 5. Contratos de Regras e Sanitização LGPD (`packages/contracts`)

### 5.1 Configuração Paramétrica de Modalidade (`TiroDeLacoConfig`)

```typescript
export interface TiroDeLacoConfig {
  modo_avaliacao: 'ACUMULATIVO_FORCAS' | 'ELIMINACAO_DIRETA';
  armadas_por_volta: number;            // Padrão: 1 (Vaca Parada: 3 ou 5)
  voltas_classificatorias: number;
  forcas: Array<{
    nome: string;                       // 'A', 'B', 'C', 'D'
    min_armadas: number;
    max_armadas: number;
  }>;
  eliminacao_direta?: {
    min_armadas_por_volta_para_seguir: number;
    volta_corte_recompra: number;
  };
  desempate: 'MATA_MATA_MORTE_SUBITA' | 'REDUCAO_RAIA';
  permite_acordo_racha: boolean;
  premiacao: {
    tipo: 'VALOR_FIXO' | 'PERCENTUAL_ARRECADADO';
    percentual_pote?: number;
    valores_fixos_centavos?: Record<string, number>;
    distribuicao_percentual?: Record<string, number>;
  };
}
```

### 5.2 Sanitizador Público Obrigatório (`sanitizePublicCompetidor`)
Toda resposta enviada a `/publico/*`, `/telao/*`, `/overlay/*` e eventos WebSocket de mídia **deve** passar por esta função pura:

```typescript
export interface PublicCompetidorDTO {
  id: string;
  nomeExibicao: string;         // Apelido de cancha ou nome (mascarado se menor optou por privacidade)
  entidadeNome: string | null;
  cidadeUf: string | null;
}

export function formatPublicDisplayName(
  nome: string,
  apelidoCancha: string | null,
  isMenor: boolean,
  mascararNomePublico: boolean
): string {
  const base = (apelidoCancha && apelidoCancha.trim().length > 0 ? apelidoCancha : nome).trim();
  if (!isMenor || !mascararNomePublico) return base;
  const parts = base.split(/\s+/);
  if (parts.length === 1) return parts[0]!;
  return `${parts[0]} ${parts.slice(1).map((p) => `${p[0]?.toUpperCase()}.`).join(' ')}`;
}
```

---

## 6. Motores Puros de Negócio (`packages/engines`)

100% funções puras TypeScript (zero I/O), compartilhadas entre `apps/api` e `apps/hub-lan`.

### 6.1 `TiroDeLacoEngine` (Strategy Pattern extensível para v2)
1. **Filtragem:** Ignorar `is_superseded === 1`.
2. **Armadas:** `POSITIVA = +1` (consome tentativa); `NEGATIVA | FALTA | WO = 0` (consome tentativa); `REPETICAO = 0` (**não consome tentativa**, mantém competidor na brete com `numero_tentativa + 1`).
3. **Ponteiro de Membro na Equipe (`resolveNextPointer`):** Em Dupla/Trio/Quarteto/Quinteto, ao concluir as tentativas de `ordem_membro_atual`, avança `ordem_membro_atual += 1` mantendo a inscrição `NA_BRETE`. Apenas quando o último membro conclui, marca a inscrição como `CONCLUIDO` e chama a próxima `AGUARDANDO`.
4. **Modo `ACUMULATIVO_FORCAS`:** Soma armadas das voltas classificatórias e **sugere** (nunca auto-publica sem PIN) as faixas `Força A/B/C/D`.
5. **Modo `ELIMINACAO_DIRETA` (Duelos/Taças):** Quem fizer menos que `min_armadas_por_volta_para_seguir` na volta é marcado `eliminado = 1` (podendo recomprar apenas se `volta <= volta_corte_recompra` e dentro de `max_recompras`).
6. **Mata-Mata + Regra "Todos Erram":** Se `maiorSubtotal === 0`, retorna `REPETIR_RODADA_TODOS_ERRARAM` (ninguém sai). Se `> 0` e 1 líder, `CAMPEAO_DEFINIDO`. Se 2+ empatados no topo, `MATA_MATA_CONTINUA`.
7. **Gerador de Contexto (`buildNarratorInsight`):** Gera frase instantânea de narração (ex.: *"2º laçador da dupla — parceiro fez positiva! Se laçar agora fecham a volta 100%."*).

### 6.2 Ordem de Chamada + Inserção Viva com Porteira Aberta (`packages/engines/src/ordering.ts`)
* `generateRestSafeOrder(entries, minRestGap, seed)`: Embaralhamento Fisher-Yates determinístico (`mulberry32`) + alocação gulosa penalizando proximidade de `C:{competidorId}` e `H:{chaveCavaloCompartilhado}`.
* `insertIntoLiveQueue(currentQueue, newEntry, minRestGap)`: Encaixa novas inscrições presenciais durante a Volta 1 apenas em posições não travadas (`locked = CONCLUIDO | NA_BRETE | próximos 3`), priorizando respeito a `minRestGap` sem alterar a brete atual.

### 6.3 Trava de Liquidez Financeira, Split, Piso Abatível e Racha (`packages/engines/src/finance.ts`)

```typescript
export interface PaymentWindowValidation {
  pixPermitido: boolean;
  cartaoPermitido: boolean;
  motivoBloqueioCartao?: string;
  diasAteInicio: number;
}

export function validatePaymentMethodWindow(
  rodeioDataInicioISO: string, // YYYY-MM-DD
  agoraISO: string,            // ISO UTC convertido p/ data civil BRT (UTC-3)
  aceitarCartaoOnline: boolean,
  cutoffDiasAntes: number
): PaymentWindowValidation {
  const inicioMs = Date.parse(`${rodeioDataInicioISO}T00:00:00-03:00`);
  const agoraMs = Date.parse(agoraISO);
  const diasAteInicio = Math.ceil((inicioMs - agoraMs) / 86_400_000);

  if (!aceitarCartaoOnline) {
    return { pixPermitido: true, cartaoPermitido: false, motivoBloqueioCartao: 'Cartão desabilitado pela organização.', diasAteInicio };
  }
  if (diasAteInicio <= cutoffDiasAntes) {
    return {
      pixPermitido: true,
      cartaoPermitido: false,
      motivoBloqueioCartao: `Vendas no cartão encerram ${cutoffDiasAntes} dias antes do rodeio para garantir liquidez dos prêmios. Utilize Pix D+0.`,
      diasAteInicio,
    };
  }
  return { pixPermitido: true, cartaoPermitido: true, diasAteInicio };
}
```

* **Split na Fonte (`calculatePaymentSplit`):** Em centavos inteiros; se `repassarTaxaCompetidor = true`, cobra `valorBase + taxaPlataforma + taxaGateway` e repassa `valorBase` líquido ao CTG.
* **Piso Operacional Abatível (`calculatePisoComplementar`):** `Math.max(0, pisoMinimoCentavos - totalSplitOnlinePagoCentavos)`.
* **Racha Exato (`calculateRachaDistribution`):** Divide `poteCentavos` entre $N$ finalistas usando `Math.floor(pote / N)` e soma o resto (`pote % N`) à primeira parcela, provando soma exata de 100% dos centavos.

### 6.4 Validador LGPD de Menores (`packages/engines/src/lgpd.ts`)
* `calculateAgeOnDate(dataNascimentoYYYYMMDD, rodeioDataInicioYYYYMMDD): number`
* Se `idade < 18`: bloqueia inscrição (HTTP `422`) caso faltem `responsavel_legal_nome`, `responsavel_legal_cpf` (11 dígitos válidos com dígito verificador) ou `consentimento_lgpd_em`.

---

## 7. Contratos de API REST, PIN Server-Side, RBAC e WebSockets

### 7.1 Endpoints REST (Prefixo `/api/v1`)

| Método | Rota | Perfis (RBAC) | Regra de Negócio & Segurança |
| :--- | :--- | :--- | :--- |
| `POST` | `/auth/login` / `/auth/login-pin` | Público | Email+senha ou `rodeio_id + pin` (6 dígitos) / QR Code. |
| `GET/POST` | `/rodeios/:id/preflight` | `PATRAO`, `DIRETOR_CAMPEIRO`, `SECRETARIA` | Executa/registra os 6 checks do **Autodiagnóstico Pré-Voo (D-2)**, incluindo botão "Rodar Ensaio 5 Armadas e Limpar". |
| `POST` | `/rodeios/:id/iniciar-operacao` | `PATRAO`, `DIRETOR_CAMPEIRO` | Muda status para `EM_ANDAMENTO`. **Bloqueia (HTTP 409)** se `preflight.aprovado !== 1` (salvo override explícito com `pin` + `motivo` gravado em `audit_logs`). |
| `POST` | `/rodeios/:id/canchas` / `/modalidades` | `PATRAO`, `DIRETOR_CAMPEIRO` | CRUD multi-cancha e presets paramétricos MTG-RS. |
| `POST` | `/publico/rodeios/:slug/pre-fila` | Público | Formulário ultraleve na fila do parque; valida LGPD se menor e gera `codigo_curto` de 4 caracteres válido por 12h. |
| `GET` | `/rodeios/:id/pre-fila/:codigoCurto` | `SECRETARIA` | Retorna dados prontos da pré-fila para confirmação instantânea no balcão. |
| `POST` | `/rodeios/:id/inscricoes/turbo` | `SECRETARIA` | **Modo Turbo (< 20s):** Aceita CPF/Nome + Modalidade + Pagamento (ou `codigo_curto` da pré-fila), gera `SEC-XXXX`, dispara `insertIntoLiveQueue` se porteira aberta e retorna payload ESC/POS. |
| `POST` | `/publico/rodeios/:slug/checkout` | Público | Aplica `validatePaymentMethodWindow` (trava cartão em D-5), exige `termo_aceite_versao` + LGPD se menor, gera Pix D+0 com Split. |
| `POST` | `/rodeios/:id/inscricoes/:inscId/recompra` | `SECRETARIA`, Público | Valida `permite_recompra`, `max_recompras`, `volta_corte_recompra` e `porteira_fechada_em`. |
| `POST` | `/modalidades/:id/voltas/gerar-ordem` | `DIRETOR_CAMPEIRO` | Executa `generateRestSafeOrder` em uma `cancha_id`. |
| `POST` | `/canchas/:canchaId/chamar-proximo` / `/pular` | `NARRADOR`, `JUIZ`, `DIRETOR_CAMPEIRO` | Move ponteiro da brete, carimba `check_in_cancha_em` (prova anti-chargeback) e emite WebSocket. |
| `POST` | `/canchas/:canchaId/julgamentos` | `JUIZ`, `JUIZ_CHEFE` | Idempotente (`client_mutation_id`), avança `ordem_membro_atual` ou próxima inscrição, agenda emissão mídia com `broadcastDelayMs`. |
| `POST` | `/canchas/:canchaId/julgamentos/:id/desfazer` | `JUIZ`, `JUIZ_CHEFE` | Janela de 5s enquanto volta `EM_ANDAMENTO`; cancela broadcast pendente ou envia selo `REVISADO`. |
| `POST` | `/canchas/:canchaId/julgamentos/:id/revisar` | `JUIZ_CHEFE`, `DIRETOR_CAMPEIRO` | **Exige `pin` válido no body** + `motivo` (≥ 10 chars); supersede registro + grava `audit_logs` (`pin_verificado = 1`). |
| `GET` | `/canchas/:canchaId/voltas/:voltaId/previa-homologacao` | `JUIZ_CHEFE`, `DIRETOR_CAMPEIRO` | Retorna **sugestão** de forças/classificados/eliminados para conferência humana antes de publicar. |
| `POST` | `/canchas/:canchaId/voltas/:voltaId/homologar` | `JUIZ_CHEFE`, `DIRETOR_CAMPEIRO` | **Exige `pin` verificado server-side via bcrypt**; grava `homologada_por_pin_em`, cria `audit_logs`, publica forças e gera próxima fase. |
| `POST` | `/canchas/:canchaId/voltas/:voltaId/acordo-racha` | `DIRETOR_CAMPEIRO`, `PATRAO` | **Exige `pin` verificado server-side**; gera `premiacoes_homologadas` com divisão exata de centavos. |
| `GET` | `/canchas/:canchaId/contingencia/export` | `SECRETARIA`, `DIRETOR_CAMPEIRO`, `NARRADOR` | **Botão de Pânico:** PDF A4 + CSV instantâneos da fila e pontuação atual. |
| `POST` | `/financeiro/caixa/abrir` / `/fechar` | `SECRETARIA`, `TESOUREIRO` | Controle de turno presencial por operador. |
| `POST` | `/rodeios/:id/converter-creditos-chuva` | `PATRAO`, `TESOUREIRO` | Converte inscrições pagas em `creditos_competidores` (exige `pin`). |
| `POST` | `/financeiro/webhooks/:provider` | Gateway (Assinado) | Processamento idempotente via `gateway_payment_id`. |
| `GET` | `/relatorios/rodeios/:id/fechamento-financeiro` | `PATRAO`, `TESOUREIRO` | Fechamento limpo (Online vs. Balcão, Split, Piso Abatível, Prêmios, Saldo) + exportação PDF/CSV + Webhook ERP. |
| `GET` | `/sync/snapshot/:rodeioId` | Service Token (`HUB_LAN`) | Baixa snapshot completo da Nuvem para inicializar o Hub LAN. |
| `POST` | `/sync/events` | Service Token (`HUB_LAN`) | Recebe stream `CanchaEventEnvelope[]` idempotente e replica no banco LibSQL da Nuvem. |

### 7.2 Eventos WebSocket Isolados por Cancha (Socket.IO)
Rooms: `rodeio:{rodeioId}` e `cancha:{canchaId}`.
* `cancha:brete_atualizada` (DTO público sanitizado sem PII)
* `cancha:julgamento_interno` (imediato `< 30ms` para Jurado e Narrador)
* `midia:placar_atualizado` (enviado após `broadcastDelayMs = 1500ms`, ou imediato com `revisado: true`)
* `cancha:volta_homologada` (emitido **somente** após assinatura por PIN)
* `sistema:sync_status` (`{ modo, pendingEventsCount, lastSyncAt }`)

---

## 8. Impressão Térmica ESC/POS e Ponte Local (`packages/thermal` + `apps/hub-lan`)

Geradores puros ESC/POS para bobinas **58mm (32 cols)** e **80mm (48 cols)** com codificação PC850/PC860:
1. **Comprovante de Inscrição (Modo Turbo / Normal):** CTG/Rodeio, Código em fonte dupla (`SEC-0042`), Modalidade, Integrantes, Posição na fila, Valor + Método, QR Code para `/r/{slug}`.
2. **Recibo de Premiação Homologada:** Modalidade/Força, Colocação (ou `ACORDO DE RACHA`), Valor em reais e por extenso, **Carimbo de Homologação (Nome do Diretor + Hora da assinatura PIN)**, código único e linhas de assinatura.
3. **Fechamento de Turno de Caixa:** Operador, totais por método (`DINHEIRO`, `PIX`, `CARTAO`), esperado vs. declarado e diferença.
4. **Ticket de Teste Pré-Voo (D-2):** Impresso automaticamente no Autodiagnóstico para comprovar comunicação física com a impressora antes do fim de semana.

---

## 9. Especificação de Interfaces de Campo (`apps/web`)

### 9.1 Balcão de Secretaria (`/secretaria`) — Meta Operacional: `< 20 segundos` por Inscrição
* **Aba Padrão: MODO TURBO (100% Teclado — `Tab` / `Enter`):**
  1. Campo superior destacado: **"Código Pré-Fila (4 dígitos)"** — ao digitar (ex: `A7K2`) e apertar `Enter`, carrega instantaneamente membros, modalidade e consentimento LGPD, exigindo apenas escolher `DINHEIRO / PIX / CARTÃO` e apertar `F2` para confirmar e imprimir.
  2. Sem pré-fila: busca instantânea por CPF/Nome autocompletando da base regional. Se competidor novo em categoria adulta sem restrição etária, permite criar cadastro simplificado (`cadastro_simplificado_turbo = 1`) apenas com CPF + Nome + Modalidade.
  3. Se categoria exigir idade ou competidor < 18 anos: abre bloco compacto obrigatório de **Responsável Legal (LGPD)**.
  4. Campo opcional de 1 clique **"Compartilha cavalo com"** para travar descanso entre laçadores distintos.
  5. Badge ao vivo indicando se a modalidade está de **Porteira Aberta** e em qual posição da fila a dupla será encaixada.

### 9.2 Pré-Fila Mobile por QR Code (`/r/[slug]/pre-fila`)
* Página ultraleve (< 50KB) acessada via cartaz de QR Code colado na fila da secretaria.
* O competidor seleciona modalidade, digita CPF/Nome (e dados do parceiro/responsável se menor), aceita o termo e recebe uma tela de alto contraste com o **Código de 4 Dígitos gigante** (ex.: **`K9P4`**) para ditar no balcão e pagar sem digitação do atendente.

### 9.3 Terminal do Jurado (`/jurado/[canchaId]`) — Sol Forte, Poeira e Sem Olhar a Tela
* **Paleta High-Contrast Daylight:** Fundo `#FFFFFF`, texto `#09090B`, bordas `2px solid #18181B`.
* **Áudio + Vibração (`audio-haptics.ts`):** `POSITIVA` (bipe `880Hz` 120ms + `vibrate(60)`), `NEGATIVA` (bipe duplo `240Hz` + `vibrate([80,50,80])`), `REPETICAO` (`520Hz` + `vibrate(140)`).
* **Indicador de Equipe:** Destaca exatamente o integrante na brete (`Laçador 2 de 4`).
* **Botões Thumb Zone (`min-height: 88px`):** `POSITIVA (1/P)`, `NEGATIVA (2/N)`, `REPETIÇÃO (3/R)`, `FALTA/W.O.` + Toast de **Desfazer (5s)** cancelando o broadcast pendente do telão/OBS antes de ir ao ar.

### 9.4 Cockpit do Narrador (`/narrador/[canchaId]`)
* 3 blocos sem scroll: **NA BRETE** (apelido `44px`, membro atual, CTG/RT, cavalo, `insightNarrador`), **FILA DA MANGUEIRA** (próximos 5 com `CHAMAR AGORA` e `PULAR`), **ÚLTIMO LANÇAMENTO + Botão de Pânico (Exportar PDF/CSV)**.

### 9.5 Autodiagnóstico Pré-Voo (`/painel/pre-voo`) — Obrigatório em D-2
Painel interativo com semáforo verde/vermelho verificando automaticamente:
1. **Saúde do Banco LibSQL WAL:** Teste de escrita/leitura e verificação de `PRAGMA journal_mode = wal`.
2. **Secure Context (HTTPS/LAN):** Confirmação de Service Worker + IndexedDB ativos.
3. **Impressora Térmica:** Botão "Imprimir Ticket Pré-Voo" + confirmação do operador.
4. **Conexão de Tablets:** Aguarda ping WebSocket de pelo menos 1 dispositivo aberto em `/jurado/*`.
5. **Ensaio Guiado de 5 Armadas:** Executa simulação completa em memória/ensaio (5 armadas + 1 fechamento de volta + limpeza automática dos dados fictícios).
6. **Teste do Botão de Pânico:** Baixa e valida geração de PDF/CSV de contingência.
* Ao completar os 6 itens, habilita o botão verde **"LIBERAR RODEIO PARA OPERAÇÃO"**.

### 9.6 Painel Patronagem (`/painel`), Mídia (`/overlay`, `/telao`) e Portal (`/r/[slug]`)
* **Modal de Homologação por PIN:** Antes de homologar qualquer volta ou encerrar por racha, o sistema exibe a prévia calculada + aviso jurídico claro (*"Os cálculos abaixo são sugestão técnica. A homologação esportiva é soberana da Comissão Julgadora."*) e exige digitação do **PIN de 6 dígitos** do Diretor Campeiro / Juiz Chefe.
* **Checkout Online (`/r/[slug]`):** Exibe Pix D+0 em destaque; quando `diasAteInicio <= cartao_cutoff_dias_antes`, desabilita automaticamente o botão de cartão exibindo o motivo claro; exige checkbox de Termos de Uso + Declaração de Não-Reembolso após início da prova.
* **Overlay OBS (`/overlay/[rodeioId]/[canchaId]`):** 1920x1080 transparente (`?chroma=green`), 60fps, delay anti-gafe e nomes sanitizados conforme LGPD.

---

## 10. Matriz de QA & Teste de Caos — 20 Cenários Obrigatórios

O projeto só é considerado aprovado quando **todos os 20 cenários** passarem nos testes automatizados (Vitest + Playwright):

1. **Paridade Unificada (Teste de Caos — `apps/hub-lan/test/chaos-parity.test.ts`):** Simular **300 inscrições**, **1.200 julgamentos** distribuídos em **2 canchas simultâneas** com **10 desconexões aleatórias** durante o envio do stream para a Cloud API; comprovar **100% de paridade** (contagem de registros, soma de armadas, distribuição de forças A/B/C e totais financeiros em centavos) entre o SQLite WAL do Hub LAN e o banco LibSQL da Nuvem.
2. **Multi-Cancha Isolada:** Lançamentos simultâneos na Cancha 1 e na Cancha 2 sem vazamento de eventos Socket.IO entre telas.
3. **Ponteiro de Membro em Quarteto:** Lançar membros 1 e 2, reiniciar completamente o processo `hub-lan` e comprovar retomada exata no **Membro 3**.
4. **Inserção com Porteira Aberta:** Inscrever nova dupla na Volta 1 em andamento contendo laçador que acabou de correr; provar respeito ao `minRestGap` sem alterar posições travadas.
5. **Cavalo Compartilhado:** Pai e filho (CPFs diferentes) com a mesma `chave_cavalo_compartilhado`; provar separação mínima na ordem de chamada.
6. **Duelo / Eliminação Direta:** Erro na Volta 1 elimina imediatamente; permite 1 recompra dentro da volta de corte; bloqueia a 2ª tentativa.
7. **Modo Turbo + Pré-Fila QR Code:** Competidor gera código de 4 dígitos em `/pre-fila`; secretaria resgata em 1 chamada, conclui matrícula `SEC-XXXX` e emite payload ESC/POS com código impresso.
8. **Trava de Cartão D-5 e Pix D+0:** Rodeio começando em 3 dias → checkout bloqueia cartão com mensagem clara e libera Pix D+0; rodeio começando em 10 dias → libera ambos.
9. **Lastro Anti-Chargeback:** Confirmar gravação de `termo_aceite_em`, `termo_aceite_ip` na inscrição online e carimbo automático de `check_in_cancha_em` quando o competidor é chamado na brete.
10. **Homologação por PIN Server-Side:** Tentar chamar `POST /homologar` ou `POST /acordo-racha` sem PIN ou com PIN inválido → HTTP `403`; com PIN válido de `DIRETOR_CAMPEIRO` → grava `homologada_por_pin_em` e entrada em `audit_logs` com `pin_verificado = 1`.
11. **LGPD Menor de 18 Anos (Art. 14):** Tentar inscrever competidor de 11 anos na Vaca Parada sem CPF/aceite do responsável legal → HTTP `422`; com consentimento válido → aprova inscrição.
12. **Zero Vazamento de PII em Rotas Públicas:** Inspecionar recursivamente o JSON retornado por `/publico/rodeios/:slug`, `/telao` e `/overlay` garantindo ausência absoluta de `cpf`, `telefone_whatsapp`, `data_nascimento`, `email` e `responsavel_legal_cpf`; provar mascaramento de nome quando `mascarar_nome_publico = 1`.
13. **Portão Pré-Voo (D-2):** Tentar mudar rodeio para `EM_ANDAMENTO` sem `preflight.aprovado = 1` → HTTP `409`; após completar os 6 checks do pré-voo (incluindo ensaio 5 armadas + limpeza) → transição permitida com sucesso.
14. **Offline Real no Tablet (PWA):** Desconectar rede no `/jurado`, lançar 8 armadas, recarregar página (F5), reconectar e comprovar sincronização sem duplicatas.
15. **Idempotência de Stream e Webhook:** Reenviar mesmo lote de eventos e mesmo webhook Pix 3 vezes → zero duplicações.
16. **Todos Erram no Mata-Mata:** 3 finalistas fazem `0` na rodada → `REPETIR_RODADA_TODOS_ERRARAM` mantendo todos vivos.
17. **Repetição por Refugo:** `REPETICAO` + `POSITIVA` soma `1` sem consumir tentativa.
18. **Delay Anti-Gafe + Desfazer:** Acionar `DESFAZER` dentro de `broadcastDelayMs` → evento incorreto não chega ao overlay.
19. **Acordo de Racha + Piso Abatível:** Divisão de R$ 1.000,00 entre 3 finalistas soma exatos `100000` centavos; cálculo de piso abatível de R$ 400,00 zera quando split online ≥ R$ 400,00 e apura diferença exata quando inferior.
20. **Isolamento Multi-Tenant + Botão de Pânico:** Tenant A recebe `403/404` em recursos do Tenant B; `GET /contingencia/export` entrega PDF e CSV válidos em `< 1s`.

---

## 11. Seed Realista Obrigatório (`packages/db/src/seed.ts`)

Script idempotente (`pnpm db:seed`) populando:
* **Tenant:** `CTG Sentinela das Missões` (Santo Ângelo – RS, 3ª RT, `SPLIT_COM_PISO`, piso R$ 400,00, split 4%).
* **Usuários + PINs (bcrypt):** Patrão (`patrao@sentinela.com.br` / `campeira123` / PIN `111111`), Diretor Campeiro (`222222`), Juiz Chefe (`333333`), Juiz C1 (`444444`), Juiz VP (`444445`), Narrador (`555555`), Secretaria (`666666`).
* **Rodeio:** `38º Rodeio Crioulo Internacional de Santo Ângelo` (slug `38-rodeio-santo-angelo`, `data_inicio` = hoje + 10 dias no seed de demonstração, `preflight_aprovado_em` preenchido para permitir teste imediato + um 2º rodeio em `RASCUNHO` sem pré-voo para testar a trava D-2).
* **2 Canchas:** `Cancha Principal (C1)` e `Cancha Vaca Parada (VP)`.
* **4 Modalidades:**
  1. `Laço Dupla` (`C1`, `ACUMULATIVO_FORCAS`, 4 voltas, Forças A [7-8], B [5-6], C [4], Online R$ 240 / Balcão R$ 260, porteira aberta, descanso mín. 4).
  2. `Duelo Individual — Taça das Missões` (`C1`, `ELIMINACAO_DIRETA`, 1 recompra até volta 1, Online R$ 120 / Balcão R$ 150).
  3. `Laço Quarteto` (`C1`, `ACUMULATIVO_FORCAS`, 4 membros, 3 voltas).
  4. `Vaca Parada — Piá e Prendinha` (`VP`, `VACA_PARADA`, série de 5 armadas, idade máx. 12 anos, `exige_responsavel_menor = 1`, R$ 40).
* **Competidores & Pré-Fila:** 6 CTGs/Piquetes da região das Missões/RS, 32 competidores (incluindo 6 menores de 12 anos com dados de responsável legal e 2 com `mascarar_nome_publico = 1`), 20 duplas (com 2 laçadores em 3 duplas + 1 par pai/filho com `chave_cavalo_compartilhado`), 4 quartetos, **3 códigos de pré-fila ativos** (`A7K2`, `M4P9`, `T8R3`) e 4 patrocinadores.

---

## 12. Plano de Execução em 6 Etapas para o Codex (Build Order)

Execute **exatamente nesta ordem**, validando 100% do Gate de Aceitação antes de iniciar a etapa seguinte:

### Etapa 1 — Monorepo, Banco Unificado LibSQL/Drizzle e Seed
* Configurar Turborepo, `pnpm-workspace.yaml`, TypeScript strict, `packages/contracts` (Zod + Sanitizador LGPD) e `packages/db` (**schema único `sqlite-core`**, client factory com pragmas WAL, migrations SQL e `seed.ts`), além de `infra/Caddyfile.lan` e `infra/docker-compose.cloud.yml`.
* **Gate:** `pnpm db:migrate && pnpm db:seed && pnpm typecheck`.

### Etapa 2 — Motores Puros e Impressão Térmica (`packages/engines`, `packages/thermal`)
* Implementar `TiroDeLacoEngine` (Acumulativo + Eliminação Direta + Ponteiro de Membro + Mata-Mata + Insight Narrador), `VacaParadaEngine`, `generateRestSafeOrder`, `insertIntoLiveQueue`, `FinancialSplitCalculator`, `validatePaymentMethodWindow` (D-5), `LgpdPrivacyGuard` e templates ESC/POS 58/80mm (incluindo Ticket Pré-Voo).
* **Gate:** Vitest 100% verde cobrindo cenários 4, 5, 6, 8, 11, 12, 16, 17 e 19 da Seção 10 (`pnpm --filter @campeira/engines test && pnpm --filter @campeira/thermal test`).

### Etapa 3 — Cloud API (`apps/api`) e Field Hub LAN (`apps/hub-lan`)
* Implementar `apps/api` com RBAC, verificador de PIN server-side, Autodiagnóstico D-2, Pré-Fila QR, Modo Turbo, Checkout com trava D-5, `SandboxPaymentAdapter`, `AsaasPaymentAdapter`, Multi-Cancha Socket.IO, Botão de Pânico PDF/CSV e receptor `/sync/events`.
* Implementar `apps/hub-lan` reutilizando o **mesmo** `packages/db` em arquivo local WAL + `local_event_store` + Worker de push para Nuvem + Local Print Bridge.
* **Gate:** Testes de integração Vitest validando cenários 2, 3, 7, 9, 10, 13, 15, 18 e 20 (`pnpm --filter @campeira/api test && pnpm --filter @campeira/hub-lan test`).

### Etapa 4 — Interfaces de Campo Offline-First (`apps/web/(cancha)`)
* Configurar PWA + Dexie.js (`offline-db.ts`) + `audio-haptics.ts`.
* Construir `/jurado/[canchaId]` (High-Contrast Daylight + Áudio/Vibração + Desfazer 5s + Membro da Equipe), `/narrador/[canchaId]` (Brete + Fila + Pular + Botão de Pânico) e `/secretaria` (**Modo Turbo < 20s** + Resgate Pré-Fila 4 dígitos + Cavalo Compartilhado + Caixa + ESC/POS).
* **Gate:** `pnpm --filter @campeira/web typecheck && pnpm --filter @campeira/web build`.

### Etapa 5 — Pré-Voo, Mídia Multi-Cancha, Portal LGPD e Backoffice (`apps/web`)
* Construir `/painel/pre-voo` (Autodiagnóstico D-2 + Ensaio 5 armadas), `/painel` (Wizard MTG-RS, Modal de Homologação por PIN, Racha, Crédito Chuva, Fechamento Financeiro + Piso Abatível), `/overlay/[rodeioId]/[canchaId]`, `/telao/[rodeioId]/[canchaId]`, `/r/[slug]` e `/r/[slug]/pre-fila`.
* **Gate:** `pnpm build && pnpm typecheck`.

### Etapa 6 — Teste de Caos de Paridade + Validação E2E (Playwright)
* Implementar e executar `apps/hub-lan/test/chaos-parity.test.ts` (**Cenário 1**: 300 inscrições, 1.200 julgamentos em 2 canchas, 10 desconexões, 100% paridade Hub ↔ Nuvem).
* Implementar suíte Playwright E2E cobrindo:
  1. Travamento do rodeio sem Pré-Voo D-2 → execução do Autodiagnóstico → liberação.
  2. Pré-fila mobile gerando código de 4 dígitos (incluindo menor na Vaca Parada com consentimento LGPD) → resgate no Modo Turbo da secretaria em segundos.
  3. Checkout online validando trava de cartão em D-5 e aprovação Pix D+0 Sandbox.
  4. Operação simultânea em `/jurado/C1`, `/jurado/VP`, `/narrador/C1` e `/overlay/C1` com desconexão offline real do jurado, refresh (F5), reconexão e verificação de zero PII nas telas públicas.
  5. Revisão com PIN pelo `JUIZ_CHEFE`, homologação por PIN das Forças A/B/C, encerramento por **Acordo de Racha**, exportação do **Botão de Pânico** e conferência do **Fechamento Financeiro** com piso abatível.
* **Gate Final:** `pnpm test && pnpm test:chaos && pnpm test:e2e`.