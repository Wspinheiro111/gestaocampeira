# Diagnóstico preparatório do banco do Hub

Antes de importar qualquer rodeio, o serviço local pode executar `POST /api/v1/preflight/diagnostico-banco` usando a credencial de serviço configurada no Hub (`HUB_SYNC_TOKEN`), a identidade configurada (`HUB_DEVICE_ID`) e um `client_mutation_id` UUIDv7 no corpo. A credencial é destinada à comunicação entre serviços e não deve ser exposta ao navegador nem ao tablet.

O diagnóstico verifica, na conexão que executa a prova, WAL, `synchronous=FULL`, chaves estrangeiras, gatilhos recursivos, espera de 5 segundos e modo de escrita. Em uma transação real no arquivo local, cria uma tabela de nome aleatório, grava e relê um valor e reverte a transação; ao final, verifica que a tabela de ensaio não permaneceu no schema. Também grava um valor aleatório em outro banco temporário, criado no mesmo diretório, fecha e reabre esse arquivo e confere o valor; o diretório temporário é removido ao terminar normalmente. Não importa dados, não reserva autoridade, não altera o rodeio e não grava evento de operação.

A resposta indica `escrita_leitura_transacional: true` e `persistencia_apos_reabertura: true`, mas também `durabilidade_em_disco_verificada: false`: o fechamento e a reabertura de um arquivo temporário não comprovam sobrevivência a uma falha elétrica. Uma interrupção abrupta pode deixar o diretório temporário, que contém somente o valor aleatório. A resposta traz `aprova_preflight: false`, pois esta prova isolada não verifica HTTPS/Service Worker, tablet, impressora, ensaio de cinco armadas nem contingência, e não marca o checklist como aprovado. A liberação está descrita em [Liberação do rodeio](#liberação-do-rodeio).

O Hub também disponibiliza `POST /api/v1/preflight/ensaio-cinco-armadas` para serviço autenticado, com `client_mutation_id` UUIDv7. O ensaio cria um banco temporário isolado no diretório real do Hub, aplica as migrations existentes e gera dados exclusivamente fictícios. Uma instância isolada da API executa as rotas reais de sorteio, chamada, cinco julgamentos, prévia e homologação de uma classificatória usando credenciais geradas para o próprio ensaio. Antes de declarar sucesso, confere os cinco julgamentos, a fila concluída, a volta homologada, a auditoria, a evidência de PIN e os eventos; fecha a instância e remove o diretório temporário. A credencial e o PIN do ensaio não pertencem ao rodeio real.

Este ensaio automatizado não prova operação de tablet ou impressora, não realiza homologação do rodeio real e não aprova o pré-voo. Em interrupção abrupta do processo pode sobrar um diretório `.gestaocampeira-ensaio-*`, contendo apenas dados fictícios; o sucesso só é retornado após a limpeza normal.

O ensaio também chama a rota real de exportação de contingência enquanto a volta fictícia está ativa. Confere o ZIP, abre o PDF e verifica se o CSV contém a inscrição e as cinco armadas esperadas. A prova é feita dentro da API isolada: não verifica download no navegador nem marca o check do botão de contingência, que tem teste próprio.

## Evidências técnicas na nuvem

Antes de importar o rodeio, o serviço autorizado chama `POST /api/v1/preflight/gerar-evidencias-tecnicas` no Hub com `client_mutation_id` e `rodeio_id`. O Hub executa novamente o diagnóstico real do banco e o ensaio isolado; somente após ambos terminarem gera um envelope assinado com a credencial do serviço, o rodeio, a identidade do Hub, o identificador da solicitação e a hora de conclusão. A credencial não deve ser disponibilizada ao navegador. A assinatura identifica a declaração do serviço Hub confiável; ela não é uma atestação de hardware e não prova que o serviço ou o equipamento estejam livres de comprometimento.

O serviço chamador conserva o envelope e o envia ao Hub por `POST /api/v1/preflight/enviar-evidencias-tecnicas`. O Hub o encaminha à nuvem autenticada, sem divulgar a credencial. A nuvem valida a assinatura, o tenant vinculado à credencial e o estado de preparação do rodeio. A primeira entrega deve chegar em até 15 minutos da conclusão e aceita até um minuto de adiantamento do relógio do Hub. A transação grava apenas os dois checks técnicos, seus detalhes e o recibo idempotente imutável com o envelope completo; não aprova o checklist nem reivindica autoridade. A conferência criptográfica posterior depende da credencial utilizada na época: ainda não há gerenciamento de versões de chave para rotação. Para recuperar uma resposta perdida, reenvie **exatamente o mesmo envelope**: a nuvem devolve o recibo já confirmado mesmo após a janela de primeira entrega. Uma prova diferente com o mesmo identificador é recusada. Se a primeira entrega não foi confirmada e a prova expirar, execute novamente com um novo identificador.

Uma prova mais antiga não substitui outra mais recente, e uma prova de outro Hub não substitui silenciosamente a identidade já registrada. Para trocar de Hub, a direção reabre o pré-voo com um motivo e refaz os seis testes.

Os checks de contexto seguro, impressora, tablet e contingência não podem ser inferidos dessas provas: cada um tem o próprio teste. Não há serviço que conserve e reenvie o envelope em segundo plano.

## Recuperação da confirmação

Quando a nuvem estiver configurada, o serviço autorizado pode usar `POST /api/v1/preflight/coletar-e-enviar` no Hub com `client_mutation_id` e `rodeio_id`. O Hub consulta primeiro o recibo da nuvem para a mesma entidade, rodeio e identidade de dispositivo. Se já existir, retorna o resultado confirmado sem repetir os testes; se não existir, executa as provas e envia o envelope. Após erro ou perda de resposta, o chamador deve repetir a solicitação **com o mesmo identificador**. O recibo também permite recuperar uma confirmação perdida depois do reinício do Hub, desde que o chamador tenha conservado esse identificador. Para executar um novo diagnóstico, use outro identificador.

A consulta não concede autoridade de operação e não altera o checklist. O Hub não inicia uma nova prova se não conseguir consultar a nuvem. Não existe um processo em segundo plano que guarde o identificador e faça tentativas por conta própria.

## Teste da impressora e confirmação visual

O Hub lê `PRINTER_MODE` (`PREVIEW_ONLY`, `TCP` ou `SPOOLER`), `PRINTER_TCP_HOST` e `PRINTER_TCP_PORT` ou `PRINTER_SPOOLER_QUEUE`, além da largura e codificação da bobina. O modo padrão é `PREVIEW_ONLY`: ele não comprova envio nem impressão física. O destino é configurado no Hub, nunca informado por uma requisição externa.

O serviço interno autorizado chama `POST /api/v1/preflight/impressora/enviar` com `client_mutation_id`, `rodeio_id`, `entidade` e `evento`. O Hub grava um recibo local antes de tentar o envio e imprime o ticket ESC/POS com um código aleatório. Repetir o mesmo identificador não envia novamente; dados diferentes com o mesmo identificador são recusados. Se o processo cair durante o envio ou o transporte falhar, o resultado é `EM_ENVIO` ou `INCERTO`: não há reenvio automático, pois o papel pode ter sido impresso. É preciso conferir a impressora antes de iniciar outro teste com um novo identificador. O recibo local é uma proteção contra repetição do efeito físico, não é uma segunda fila de sincronização.

Um recibo existente continua consultável com a mesma solicitação mesmo se a impressora tiver sido desconfigurada; iniciar um novo envio exige um destino configurado. Se a impressora ou a conexão forem alteradas, faça um novo teste: a verificação anterior não comprova o equipamento recém-configurado.

Quando o transporte aceita os bytes, a resposta informa `ENVIADO` e fornece uma prova assinada, mas **não informa que houve impressão física**. O código de confirmação aparece no ticket, não no corpo da resposta. Na nuvem, um usuário autenticado com perfil de patrão, direção campeira ou secretaria chama `POST /api/v1/rodeios/:id/preflight/confirmar-impressora` com outro `client_mutation_id`, a prova assinada e o código lido do papel. A nuvem confere o código, a assinatura, o nome atual da entidade e do rodeio, a identidade do Hub das provas técnicas e o prazo de 48 horas. A confirmação, seu recibo e a auditoria são gravados na mesma transação, sem guardar o código em texto. Um ticket não pode ser confirmado novamente com outro identificador. A operação registra a declaração visual do responsável e não aprova o pré-voo completo.

O teste automatizado usa um receptor TCP real para conferir os bytes e exercitar a confirmação; ele não substitui verificar uma impressora física com papel no local do rodeio. A interface do painel para iniciar e confirmar esse procedimento está descrita abaixo.

## Conexão do jurado

Após as provas técnicas, um juiz ou juiz-chefe autenticado na nuvem pode solicitar `POST /api/v1/rodeios/:id/preflight/sessao-jurado`, informando `client_mutation_id` e a cancha. A nuvem confere o rodeio, a cancha, o usuário e a evidência técnica do Hub e emite uma sessão assinada válida por cinco minutos, restrita ao teste de pré-voo. Ela não autoriza julgamentos nem entrada nas salas operacionais.

A emissão grava um recibo idempotente na nuvem. Repetir o mesmo identificador e os mesmos dados devolve a mesma sessão, sem estender sua validade; depois de expirada ou se a assinatura deixar de ser verificável, é necessário solicitar outra com um novo identificador. Reutilizar o identificador para outro pedido é recusado. O recibo contém a sessão assinada, que continua restrita ao teste e expira em cinco minutos.

O dispositivo conecta à namespace Socket.IO `/preflight` do Hub usando a sessão e envia `preflight:ping`. O Hub confirma a conexão e devolve um código aleatório ao dispositivo. Um serviço interno autorizado obtém a prova por `POST /api/v1/preflight/tablet/verificar` para o mesmo rodeio e cancha; a prova assinada contém somente o hash do código e um ping recente. Um patrão, diretor campeiro ou secretário autenticado confirma na nuvem o código visto no dispositivo por `POST /api/v1/rodeios/:id/preflight/confirmar-tablet`, usando novo `client_mutation_id` e a prova. A nuvem revalida o juiz, a cancha, o Hub e os prazos e registra recibos e auditoria. O código em texto não é gravado na nuvem. A confirmação marca o item do tablet.

Essa verificação comprova uma conexão autenticada e a confirmação visual do código no momento do teste. Ela não identifica o modelo físico do aparelho nem garante que a conexão continuará ativa até a abertura.

### HTTPS e funcionamento offline, medidos no aparelho

Antes de conectar, a tela `/jurado/[canchaId]` mede três coisas no próprio tablet: contexto seguro do navegador, registro e ativação do Service Worker do terminal e gravação, reabertura e leitura de um banco IndexedDB criado só para o teste e apagado em seguida. O resultado vai junto com o ping. O Hub acrescenta uma quarta conferência que a página não controla: a conexão WebSocket precisa ter sido aberta por uma página no endereço HTTPS configurado em `WEB_ORIGIN`. As quatro entram no conteúdo assinado.

O item de HTTPS só é marcado quando as quatro passam, e segue o último aparelho testado: confirmar depois um tablet sem uso offline volta a deixá-lo pendente. Um aparelho em `http://localhost` serve para o item do tablet, mas não comprova HTTPS na rede. As três primeiras medidas são declaradas pelo navegador do aparelho; um aparelho adulterado pode mentir. O teste cobre os tablets que passaram por ele, não todos os que serão usados no evento.

## Consulta do pré-voo na web

A rota `/painel/pre-voo` oferece login por e-mail e senha, consulta os rodeios da entidade e exibe os seis estados registrados na nuvem. Para múltiplas entidades com o mesmo e-mail, informe também o identificador da entidade. A sessão fica apenas na memória da página; ao sair ou recarregar é necessário entrar novamente. O painel informa o estado registrado, sem garantir que uma evidência antiga continue válida no momento da abertura.

Configure `NEXT_PUBLIC_CLOUD_API_URL` com a origem HTTPS da API antes de compilar a aplicação web; HTTP é aceito apenas para `localhost`, `127.0.0.1` ou `[::1]`. Sem essa variável, a interface usa a mesma origem e exige que o proxy encaminhe `/api/v1` à API da nuvem. A API deve autorizar a origem da web em `WEB_ORIGIN`. A variável pública identifica somente o endereço da API: não coloque nela credenciais, tokens de serviço ou segredos.

O painel conduz os seis testes, a liberação, a reabertura e o início da operação.

### Coleta pelo painel

A web pode executar as provas de banco e ensaio no Hub sem receber a credencial de serviço. Configure `NEXT_PUBLIC_HUB_API_URL` na compilação com a origem HTTPS do Hub na rede local; HTTP é aceito apenas em localhost para desenvolvimento. A origem da web deve estar autorizada em `WEB_ORIGIN` do Hub e da nuvem. Em produção o certificado LAN deve ser confiável pelo navegador.

Na cópia instalada no computador do parque, `NEXT_PUBLIC_HUB_API_URL` vale `mesma-origem`: a tela e o Hub respondem no mesmo endereço, qualquer que seja o número que a rede der. `NEXT_PUBLIC_PORTAL_URL` diz onde o público abre o portal, para o cartaz e os links que saem do parque. Na cópia da internet, sem `NEXT_PUBLIC_HUB_API_URL`, os testes de banco, impressora, tablet e contingência dão lugar ao endereço do parque onde eles são feitos; o checklist e a liberação continuam ali.

Ao escolher **Testar banco e ensaio**, o navegador consulta a identidade do Hub e solicita à nuvem uma autorização assinada, válida por cinco minutos e restrita ao usuário, rodeio, Hub e identificador da coleta. O Hub verifica a autorização e usa sua credencial interna para executar as rotas existentes e registrar a prova na nuvem. A autorização não permite imprimir, julgar nem liberar o rodeio. É um comprovante de portador: a alteração de perfil ou revogação de acesso após sua emissão não a invalida no Hub antes dos cinco minutos; por isso deve trafegar somente por HTTPS confiável e nunca ser registrada em logs ou compartilhada. Se o checklist já tiver provas técnicas, a nuvem só emite nova autorização para o mesmo Hub; não há troca de Hub implícita.

O navegador conserva o identificador da coleta no armazenamento local antes de iniciar o trabalho e o remove apenas após confirmação. Se a resposta se perder, a próxima tentativa usa o mesmo identificador e a nuvem devolve o recibo existente sem duplicar a prova. Esse armazenamento contém identificadores, não a sessão de login ou a credencial interna. Não há repetição automática em segundo plano.

### Teste da impressora pelo painel

Após registrar as provas técnicas do Hub, o operador pode selecionar **Imprimir ticket de teste**. A nuvem confere a identidade do Hub, o recibo e a assinatura das provas técnicas e emite autorização curta restrita ao ticket e ao rodeio. O Hub usa sua credencial interna para o envio; o navegador não recebe essa credencial. A autorização é um comprovante de portador com validade de cinco minutos e não é revogada antecipadamente se o perfil do usuário mudar. Use HTTPS confiável.

Antes de solicitar o envio, a página guarda no navegador os identificadores do ticket, da confirmação e do Hub. Em caso de resposta perdida ou após recarregar a página, **Consultar envio do ticket** consulta a mesma operação e não envia outro papel. Para evitar solicitações simultâneas entre abas do mesmo navegador, a interface exige suporte a Web Locks e acesso ao armazenamento local; isso não coordena navegadores ou computadores diferentes. A perda do banco local do Hub pode impedir a recuperação do recibo de impressão, portanto preserve o banco e confira a impressora antes de qualquer novo teste.

`ENVIADO` significa que o transporte aceitou os bytes, não que houve impressão física. O responsável precisa ler o código no papel e confirmá-lo no painel. O código não é guardado pelo painel: se a resposta da confirmação for perdida, consulte o mesmo ticket e digite novamente o mesmo código para recuperar o recibo. Em `EM_ENVIO` ou `INCERTO`, o papel pode ter sido impresso; não há reenvio automático. Um novo teste só é preparado após o operador indicar que conferiu a impressora, e ainda exige outro clique para enviar. Em `PREVIA`, não há prova de impressão física. O fluxo não aprova o pré-voo nem verifica o equipamento por si só.

### Conexão do jurado pelo painel

A organização escolhe uma cancha ativa e leva o teste ao tablet pelo QR Code que aparece na tela, ou abre ou copia o link. O QR Code usa o endereço em que o pré-voo foi aberto: abra a página pelo endereço `https://` da rede do parque, não por `localhost`. Nessa tela, o jurado entra com seu PIN, recebe uma sessão temporária assinada pela nuvem e conecta ao namespace `/preflight` do Hub por WebSocket. A tela exibe um código enquanto a conexão está ativa; para respeitar o prazo de ping recente do Hub, ela encerra o teste após 55 segundos. Ao desconectar ou expirar, o código desaparece e é necessário conectar novamente. O PIN e a sessão do jurado permanecem na memória da página e não autorizam julgamentos.

O responsável informa no painel o código exibido. O navegador calcula seu hash localmente, pede à nuvem uma autorização de cinco minutos limitada ao rodeio, Hub, cancha e hash e consulta o Hub sem receber a credencial interna. O Hub procura a conexão correspondente ao hash, inclusive se houver outros tablets na mesma cancha. A nuvem verifica a prova e registra a confirmação visual com auditoria; nem o PIN nem o código em texto são guardados na nuvem. A autorização assinada é um comprovante de portador e não é revogada antecipadamente se o perfil mudar durante sua validade; use HTTPS confiável.

O painel guarda no navegador os identificadores e, depois da consulta ao Hub, a prova assinada contendo o hash. Ele não guarda o código em texto. Se a resposta da confirmação se perder, o responsável pode recarregar a página e usar **Recuperar confirmação anterior** sem o código ou a conexão do tablet. A nuvem somente devolve um recibo já registrado que corresponda à prova, ao rodeio e ao mesmo responsável; não cria uma confirmação nova. A consulta continua possível após a prova expirar porque apenas lê a confirmação que já foi registrada. Se não houver recibo, é necessário confirmar com um código válido ou executar um novo teste. A opção de descartar a confirmação pendente remove somente a cópia local e não desfaz um registro já confirmado. O Web Locks evita confirmações simultâneas em abas do mesmo navegador, não entre aparelhos diferentes.

Essa tela testa o aparelho; ela não registra armadas. O terminal de julgamento fica em `/jurado/[canchaId]/operacao`.

## Teste do botão de pânico

Em **Gerar arquivos de contingência**, o navegador pede à nuvem a mesma autorização de cinco minutos usada na coleta e chama `POST /api/v1/preflight/contingencia/operador` no Hub. O Hub repete o ensaio isolado e exporta o PDF e o CSV pela rota real de contingência, com um código `CG-…` no nome do rodeio fictício. A resposta traz os arquivos e uma prova assinada com o SHA-256 de cada um e o hash do código; o código em texto só existe dentro dos arquivos.

O painel confere o SHA-256 e o início de cada arquivo e libera o download. O responsável abre os arquivos no computador da organização e digita o código. `POST /api/v1/rodeios/:id/preflight/confirmar-contingencia` confere assinatura, código, Hub, rodeio e prazo de 48 horas e grava o item, a auditoria e os recibos na mesma transação. Isso comprova que ao menos um dos arquivos foi baixado e aberto ali; não comprova que os dois foram lidos nem mede a exportação com o volume do evento, que tem teste próprio.

## Liberação do rodeio

Seis itens registrados não liberam o rodeio. `POST /api/v1/rodeios/:id/preflight`, restrita a patrão e diretor campeiro, refaz a conferência antes de gravar `aprovado = 1`:

- os seis itens marcados, com a resposta 409 nomeando os que faltam;
- a assinatura das quatro provas (técnica, impressora, tablet e contingência), para o mesmo rodeio e o mesmo Hub; uma marca sem prova assinada não libera;
- o tablet com as quatro medidas de HTTPS e funcionamento offline;
- provas com no máximo 72 horas. A SPEC pede o pré-voo em D-2 e não define validade; 72 horas foi a escolha para que o teste de quinta ainda valha na abertura de sábado.

A secretaria executa e confirma os testes, mas não libera. A decisão, com os identificadores das provas usadas, vai para a auditoria.

**Liberar** e **Iniciar operação** são passos separados. O primeiro aceita os testes; o segundo muda o rodeio para `EM_ANDAMENTO` e exige inscrições abertas. O início sem pré-voo aprovado continua possível apenas com PIN e motivo, registrados na auditoria, como prevê a SPEC.

**Carregar no computador do parque** é o passo seguinte, e só ele põe o rodeio no Hub. Com o Hub ligado e com internet, no próprio computador:

```bash
pnpm --filter @gestao-campeira/hub-lan carregar <rodeio>
```

O comando usa as variáveis com que o Hub foi ligado (`HUB_SYNC_TOKEN` e `HUB_PORT`). O painel da nuvem mostra a linha pronta para copiar em **Computador do parque**, enquanto nenhum computador assumiu, e muda sozinho quando a nuvem registra quem assumiu. Se a internet cair no meio, rode de novo no mesmo computador. Se o rodeio já estiver no banco, o Hub recusa e nada muda.

`POST /api/v1/rodeios/:id/preflight/reabrir`, também da direção e com motivo, serve para troca de Hub, impressora ou tablet. Zera os seis itens e a aprovação e guarda na auditoria tudo o que valia antes. Só funciona enquanto o rodeio está em preparação.

### Limites

- A nuvem não exige que o Hub que assume a operação seja o mesmo das provas. Trocar de computador depois da liberação, sem reabrir o pré-voo, não é detectado. Depois que o rodeio começa, a troca tem caminho próprio, com motivo e auditoria: [Troca do computador do parque](troca-do-computador.md). Ela não refaz o pré-voo.
- Nenhum teste automatizado comprova papel impresso, tablet, rede ou certificado do local. O teste de navegador usa uma impressora TCP simulada e um certificado criado para a execução.

## Testes automatizados

- `apps/hub-lan/test/cenario-13-pre-voo.test.ts`: cenário 13 da SPEC com nuvem, Hub, impressora TCP e WebSocket reais, incluindo as recusas (item pendente, marca sem prova, prova vencida, outro Hub, perfil sem autorização) e a reabertura.
- `pnpm --filter @gestao-campeira/web test:e2e:prevoo`: o mesmo caminho pelas telas, com HTTPS e Service Worker ativos, downloads e perda da resposta da liberação.
