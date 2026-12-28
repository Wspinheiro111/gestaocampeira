# GestãoCampeira

Gestão de rodeios crioulos: inscrição, cancha, julgamento, premiação e fechamento financeiro. Durante o rodeio, o **Hub** (o notebook do parque) comanda e funciona sem internet; a **nuvem** recebe a cópia, vende inscrições online e guarda o histórico.

Leia primeiro `SPEC_GESTAO_CAMPEIRA_v2.1.md`, que manda no produto, e `AGENTS.md`, que manda no código.

## Situação

| Etapa da SPEC | Situação |
| :--- | :--- |
| 1. Banco e fundação | Concluída. Registro em [histórico da Etapa 1](docs/historico-etapa-1.md). |
| 2. Regras e impressão | Concluída. |
| 3. Nuvem e Hub | Código e testes automatizados no [mapa dos cenários](docs/cenarios-obrigatorios.md). Aguarda revisão. |
| 4. Telas de campo | Jurado, narrador e secretaria com testes automatizados. Aguarda revisão e uso nos aparelhos reais. |
| 5. Pré-voo, telão, portal e painel | Telas prontas, com testes automatizados em navegador. Aguarda revisão e uso no parque, no OBS e em telão real. |
| 6. Teste de caos e ponta a ponta | Código e testes automatizados no [mapa dos cenários](docs/cenarios-obrigatorios.md#gate-da-etapa-6). Aguarda revisão. |

**Não use em rodeio oficial.** Teste automatizado verde não aprova impressora, tablet, rede do parque, certificado HTTPS, cobrança real no Asaas ou no Mercado Pago nem segurança. Os textos do termo de inscrição e da autorização do responsável por menor são provisórios e precisam de revisão jurídica.

## Rodar no computador

Requer Node 22 e pnpm 9.15.9. Na raiz:

```sh
corepack enable
pnpm install --frozen-lockfile
pnpm db:migrate
pnpm db:seed
pnpm typecheck
pnpm test
```

O banco local padrão é `data/cloud.db`. As variáveis estão descritas em `.env.example`, que é só referência: o arquivo não é carregado sozinho. O seed grava dados fictícios, só em banco local e fora de produção; o pré-voo aprovado dele é de demonstração.

| Serviço | Comando |
| :--- | :--- |
| Nuvem | `pnpm --filter @gestao-campeira/api start` |
| Hub | `pnpm --filter @gestao-campeira/hub-lan start` |
| Telas | `pnpm --filter @gestao-campeira/web dev` |

Depois de iniciar a operação no painel, o rodeio vai para o Hub ligado com `pnpm --filter @gestao-campeira/hub-lan carregar <rodeio>`.

As telas leem `NEXT_PUBLIC_CLOUD_API_URL`, `NEXT_PUBLIC_HUB_API_URL` e `NEXT_PUBLIC_PORTAL_URL` no momento da compilação. Sem o endereço do Hub, a cópia é a da internet: as telas do dia dizem em que computador do parque abrir.

| Verificação | Comando |
| :--- | :--- |
| Tipos e testes em banco descartável | `bash validation/run-gates.sh` |
| Caos: 10 quedas de internet no meio do rodeio | `pnpm test:chaos` |
| Todos os fluxos no navegador, um por vez | `pnpm test:e2e` |
| Um fluxo só | `pnpm --filter @gestao-campeira/web test:e2e:<nome>`, com os nomes em `apps/web/package.json` |
| Computador do parque em máquinas vazias, com Docker e `certutil` | `pnpm --filter @gestao-campeira/web test:e2e:instalacao` |
| Nuvem publicada num servidor vazio, com Docker e `certutil`, como administrador | `pnpm --filter @gestao-campeira/web test:e2e:nuvem` |
| Do servidor vazio ao computador do parque, com um CTG criado pela tela | `pnpm --filter @gestao-campeira/web test:e2e:do-zero` |

O navegador é o Chromium do Playwright: `pnpm --filter @gestao-campeira/web exec playwright install chromium`. Para usar outro, informe `PLAYWRIGHT_CHROMIUM_EXECUTABLE`.

## Pastas

| Pasta | Conteúdo |
| :--- | :--- |
| `packages/contracts` | Formatos de entrada e saída, validação e proteção de dados pessoais. |
| `packages/db` | Banco único da nuvem e do Hub, migrações e seed. |
| `packages/engines` | Regras esportivas e contas em centavos, sem banco nem rede. |
| `packages/thermal` | Texto dos comprovantes e bytes da impressora. |
| `apps/api` | Rotas da nuvem e do Hub. |
| `apps/hub-lan` | Processo do Hub: sincronização e impressora. |
| `apps/web` | Telas. |

## Documentação

- **Pôr no ar:** [publicação da nuvem, cópias de segurança e avisos](docs/publicacao-da-nuvem.md).
- **Antes do rodeio:** [cadastro de CTG e acesso](docs/cadastro-de-ctg.md), [ligação com o GestãoCTG](docs/ligacao-gestaoctg.md), [painel](docs/painel.md), [cadastro de modalidades](docs/cadastro-modalidades.md), [página do rodeio e pré-fila](docs/pagina-do-rodeio.md), [inscrição online e pagamentos](docs/inscricao-e-pagamentos.md), [conta de recebimento do CTG](docs/conta-de-recebimento.md), [instalação do computador do parque](docs/instalacao-do-parque.md), [pré-voo](docs/preflight-preparacao.md), [conexões locais](docs/conexoes-locais.md).
- **Durante:** [tela da secretaria](docs/secretaria.md), [balcão e recompra](docs/balcao-e-recompra.md), [impressão](docs/impressao.md), [jurado offline](docs/offline-jurado.md), [cockpit do narrador](docs/cockpit-narrador.md), [telão e transmissão](docs/telao-e-transmissao.md), [placar](docs/placar-reconexao.md), [estado da sincronização](docs/estado-sincronizacao.md), [contingência](docs/contingencia.md), [troca do computador do parque](docs/troca-do-computador.md).
- **Resultado e encerramento:** [finais e premiação](docs/finais-e-premiacao.md), [créditos por chuva](docs/creditos-chuva.md), [encerramento](docs/encerramento-do-rodeio.md), [fechamento financeiro](docs/fechamento-financeiro.md).
- **Projeto:** [cenários obrigatórios](docs/cenarios-obrigatorios.md), [identidade visual](docs/identidade-visual.md).
