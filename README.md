# GestãoCampeira — Etapa 1

Fundação do projeto. Leia primeiro `SPEC_GESTAO_CAMPEIRA_v2.1.md` e `AGENTS.md`.

## Situação da entrega

**Não aprovada no gate de aceitação.** O código foi preparado localmente, mas o ambiente não resolveu `registry.npmjs.org` (EAI_AGAIN) e não conseguiu obter o pnpm. As tentativas reais estão em `validation/gate-terminal.log` e `validation/gate-terminal-r2.log`. Não há lockfile nem snapshot de Drizzle Kit gerados. A migration inicial SQL foi derivada do DDL da SPEC, com journal para o migrator Drizzle e triggers de integridade. Antes de gerar uma segunda migration, materialize e valide o snapshot inicial com Drizzle Kit no ambiente habilitado, reconciliando nomes de constraints e preservando os triggers. Não rode `drizzle-kit generate` contra uma pasta sem baseline como se já houvesse snapshot.

SQLite nativo foi validado independentemente (`python3 validation/sqlite_check.py`): 33 verificações e 139 instruções SQL executadas na revisão 2. Uma transpilação sintática independente com TypeScript 5.8.3 também foi realizada. Isso não comprova typecheck semântico, funcionamento do driver LibSQL, Zod, execução do seed, paridade com a nuvem, infra ou os testes Vitest escritos.

## Ambiente local

Requer Node 22 e acesso ao registro npm. Na raiz:

```sh
corepack enable
pnpm install
pnpm --filter @gestao-campeira/db db:migrate
pnpm --filter @gestao-campeira/db db:seed
pnpm typecheck
pnpm test
```

O banco local padrão é `data/cloud.db` relativo à raiz. `DATABASE_URL` e `DATABASE_AUTH_TOKEN` podem ser passados pelo ambiente do processo; `.env.example` é referência de configuração, não é carregado automaticamente. Para simular o Hub em um arquivo separado, defina `DATABASE_URL=file:./data/hub-lan.db`. Seed permitido somente em banco local e fora de produção; recusa banco já ocupado por outro tenant e preserva fixture previamente aplicada. As credenciais e os CPFs de demonstração não são dados de produção. O pré-voo aprovado do seed é explicitamente uma fixture, não comprovação de diagnóstico físico.

## Decisões de escopo

- Namespace `@gestao-campeira/*` conforme comandos solicitados, em vez de `@campeira/*` dos exemplos de gates posteriores na SPEC.
- 7 workspaces: 6 pedidos na mensagem e `apps/hub-lan`, exigido pelo blueprint. Aplicações e pacotes de motores/impressão contêm somente inicialização (manifesto e configuração). Sem implementação de Etapa 2 ou posterior.
- O seed foi escrito para 30 competidores (6 menores, 2 mascarados), 1 rodeio configurado e outro rascunho para teste do pré-voo, 2 canchas, 5 modalidades (Individual solicitado + Quarteto da SPEC), 20 duplas, 4 quartetos, 6 inscrições Vaca Parada, 4 Individual, 4 Duelo, 3 pré-filas e 4 patrocinadores fictícios. Não se afirma que os dados foram gravados, pois o seed ainda não executou.
- `pre_inscricoes_fila` e `local_event_store` permanecem os armazenamentos canônicos da SPEC. `prefila_balcao` e `sync_outbox` são views consultáveis, não filas paralelas. `homologacao_pin` registra evidência vinculada a auditoria, sem PIN em texto. `mutation_receipts` prepara deduplicação transacional. Os serviços que executam a idempotência e RBAC de ponta a ponta pertencem à Etapa 3.
- Caddyfile LAN e compose declarativo do LibSQL foram preparados; serviços API/Hub/Web serão implementados nas respectivas etapas. A imagem do servidor não foi validada; configure `LIBSQL_SERVER_IMAGE` com tag/digest verificados antes de implantar.
- As constraints de escopo e consentimento são reforços de banco, não substitutos para autorização por tenant, verificação de CPF, regras de modalidade e validação de idade por categoria nos serviços futuros. As guards de banco não garantem todas as relações indiretas nem implementam Single-Writer. A deduplicação por chave única não substitui o tratamento de replay na aplicação.

## Estrutura de validação

- `packages/contracts/test/contracts.test.ts`: testes Zod, CPF, UUID, LGPD e sanitização pública.
- `packages/db/test/seed.test.ts`: teste de integração escrito para executar migração e seed duas vezes com LibSQL e verificar contagens/integridade.
- `validation/sqlite_check.py`: teste complementar de SQLite nativo, executado de fato.
- `validation/*.log`: evidência real do ambiente desta entrega.

**Não iniciar Etapa 2 até que os gates acima estejam verdes e o responsável autorize.**

## Revisão 2 — reforços na migration inicial

A migration inicial ainda não foi aplicada em ambiente real do projeto; por isso foi revisada em vez de adicionar uma migration de evolução. Foram adicionados 56 triggers para bloquear substituições de registros protegidos por `INSERT OR REPLACE` mesmo com `recursive_triggers=OFF`, colisões de chaves em `UPDATE OR REPLACE`, alterações de escopo e referências de atores de outros tenants. As proteções foram exercitadas em 33 cenários SQLite; não equivalem à validação do driver LibSQL.

As chaves protegidas rejeitam inserções duplicadas antes de resolver cláusulas `ON CONFLICT`. A futura implementação de idempotência deve consultar o receipt e conferir escopo/hash dentro da transação; não pressupor que `ON CONFLICT DO NOTHING` será aceito para essas tabelas. A rejeição não é, por si só, uma resposta idempotente de API. Identidades e escopos são estáveis; qualquer eventual transferência administrativa entre eventos exige operação de domínio explicitamente projetada.

Para executar todos os gates em um banco descartável e repetir a migration e o seed, use `bash validation/run-gates.sh`. O script não foi executado até o fim nesta sessão porque o registro npm segue inacessível. O snapshot Drizzle e o lockfile continuam pendentes.

## Revisão 3 — continuidade e rota de validação

Reproduziu-se uma falha real no ponteiro de volta ativa (aceitava uma volta de outro tenant); a evidência anterior à correção está em `validation/regressao-r3-antes.log`. A migration recebeu 13 triggers adicionais para proteger a volta ativa, o crédito, o resgate de pré-fila, o integrante com julgamento e a cadeia de supersessão. A suíte ampliada executou **48 verificações SQLite**, com casos positivos e negativos, e 152 instruções SQL (`validation/sqlite-terminal-r3.log`). Nenhuma migration foi aplicada em produção.

A validação com dependências continua bloqueada (`validation/gate-terminal-r3.log`, erro EAI_AGAIN no download do pnpm pelo Corepack). O executável Corepack existe, mas não tem o pnpm 9.15.9 em cache. O gate não foi aprovado e a Etapa 2 não começou, mesmo com a autorização de continuidade recebida.

Foi preparado o workflow `.github/workflows/etapa-1.yml`, sem publicação nesta sessão. Em um clone do projeto com Node 22, Python 3 e acesso ao npm, execute:

```sh
corepack enable
bash validation/run-gates.sh
bash validation/prepare-baseline.sh validation/generated-baseline
```

O segundo script usa Drizzle Kit real para gerar uma migration candidata e snapshot em diretório temporário, compara as colunas, defaults, chaves estrangeiras, índices, checks e autoincremento, acrescenta os triggers existentes e executa os testes SQLite no candidato. O comparador foi testado com estruturas equivalentes e divergências deliberadas de default e CHECK (`validation/baseline-verifier-r3.log`); a geração real continua pendente. A comparação é estrutural, não substitui revisão dos SQL das views/triggers nem o teste LibSQL. Não copie o snapshot isoladamente sem reconciliar o SQL gerado. O workflow entrega o candidato e os logs como artefatos para revisão; não altera a branch nem publica aplicações. Se houver divergência, corrigir o schema, regenerar e executar os gates com o candidato em banco descartável antes de adotá-lo e versionar o lockfile.

Autorização para continuar recebida. Avançar para a Etapa 2 imediatamente após o gate real verde, sem pedir nova autorização, respeitando a SPEC.

## Revisão 4 — consumo único e integridade do seed

Regressão reproduzida em SQLite: crédito consumido podia voltar a ficar disponível. Foram adicionados dez triggers para proteção contra reutilização, alteração/exclusão/substituição de créditos consumidos e resgates de pré-fila concluídos, inclusive UPDATE OR REPLACE com recursive_triggers desativado. A suíte independente passou em 61 verificações (162 instruções SQL). O seed agora confere as identidades das fixtures na repetição e falha sem alteração caso incompletas; foi escrito um teste de integração para banco parcial, ainda não executado com LibSQL. O DNS do ambiente continua bloqueando a instalação via Corepack; CI remoto não executado e Etapa 2 não iniciada. 
