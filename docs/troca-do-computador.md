# Troca do computador do parque

O Hub é o único que escreve durante o rodeio. Se o notebook queimar, molhar ou for levado, a nuvem tem uma cópia do que ele já mandou, e outro computador refaz o rodeio a partir dela. A SPEC não descreve esse procedimento; o que está aqui é uma extensão.

## Antes de trocar

| O que aconteceu | O que fazer |
| :--- | :--- |
| Faltou internet | Nada. O Hub continua funcionando e envia tudo quando ela voltar. |
| O notebook desligou e liga de novo | Ligar o Hub outra vez, com o mesmo banco. O que foi confirmado continua lá. |
| O notebook não liga, mas o disco abre | **Copiar o banco**, sem trocar no painel. Não se perde nada. |
| O disco se perdeu junto | **Trocar pelo painel** e refazer o rodeio em outro computador. |

### Copiar o banco

Com o Hub desligado, copie do disco os três arquivos do banco: o que está em `HUB_DATABASE_URL` (`/var/lib/campeira/banco/hub.db` no computador instalado com código) e os de mesmo nome terminados em `-wal` e `-shm`. O `-wal` pode ter as últimas armadas; sem ele, elas ficam para trás. No outro computador use a mesma configuração, inclusive o mesmo `HUB_DEVICE_ID`, e não ligue mais o antigo.

## O que se perde na troca pelo painel

O computador antigo pode ter gravado algo que ainda não tinha saído para a nuvem. A tela mostra até que registro a nuvem recebeu e quando.

- **Armadas voltam.** Cada tablet de jurado guarda as que lançou. Ele percebe que o Hub é outro, para, mostra as que faltam e oferece reenviar.
- **Inscrição de balcão, pagamento, movimento de caixa, chamada do narrador, homologação e premiação não voltam.** Quem fez precisa refazer. O dinheiro da gaveta conta essa história: confira o caixa antes de continuar.
- **O registro de impressões** fica só no Hub e não é refeito.

Com a internet funcionando, o Hub envia a cada 2,5 segundos, e a perda tende a ser de poucos registros. Sem internet, é tudo o que foi feito desde a queda.

## Deixe um reserva pronto

Trocar no meio da prova só é rápido se o segundo computador já estiver preparado. Antes do rodeio, [instale o reserva](instalacao-do-parque.md) com um código próprio e teste a impressora nele. O certificado é do CTG, então os aparelhos já confiam no reserva.

## Trocar

**No painel**, em **Preparar o rodeio › Computador do parque**, o patrão ou o diretor campeiro:

1. Confere até onde a nuvem recebeu.
2. Marca que o computador antigo está desligado, escreve o motivo e confirma. Se chegar registro novo enquanto a pessoa confere, a troca para: o antigo ainda está vivo.

Se houver reserva instalado, a tela pede para escolher qual entra. Se não houver, a troca é registrada do mesmo jeito e a tela gera o código para instalar um computador agora.

**No computador que entra**, com internet e na rede dos aparelhos:

1. Confirme que o antigo está fora da tomada e da rede.
2. Rode `sudo campeira carregar`. Se ele acabou de ser instalado com o código da troca, o próprio comando de instalação já faz isso.

Ele refaz o rodeio com a cópia da nuvem e passa a atender no endereço do antigo. Ninguém precisa mexer nos tablets.

O rodeio inteiro fica pronto, ou nada é gravado. Se a internet ou a energia cair no meio, é só repetir. O programa não toca em banco que já tenha algum rodeio.

Entre ligar o Hub e o comando terminar, ele responde `503` com o código `HUB_SEM_RODEIO` a tudo que não seja carga, sincronização ou pré-voo. Os tablets e as telas esperam com o aviso "O computador do parque ainda está sem o rodeio", sem perder a sessão nem as armadas guardadas, e voltam sozinhos quando o rodeio chega. Isso vale também no dia da instalação, antes da primeira carga.

### Computador instalado à mão

Quem não usa o código cria um banco vazio com `DATABASE_URL=<o mesmo valor de HUB_DATABASE_URL> pnpm db:migrate`, repete a configuração do antigo com o `HUB_DEVICE_ID` que a tela mostrou, liga o Hub, as telas e o Caddy no mesmo endereço da rede e roda o comando da tela: `pnpm --filter @gestao-campeira/hub-lan recuperar <rodeio>`. O reserva preparado assim precisa também da pasta de dados do Caddy do principal (`~/.local/share/caddy`), que tem chave privada. Sem ela, cada aparelho pede um certificado novo.

**Na cancha:**

1. Em cada tablet de jurado, toque em **Conferir armadas com o Hub** e reenvie as que faltarem.
2. Compare a brete de cada cancha com o que o narrador tem.
3. Na secretaria, refaça as inscrições e os pagamentos que ficaram para trás.

**O antigo precisa ficar desligado.** Sem internet, ele não tem como saber da troca e continuaria aceitando armadas que ninguém vai receber. Se for religado com internet, a nuvem avisa e ele para: responde `503` com o código `HUB_SUBSTITUIDO` a quase tudo e lembra disso mesmo depois de reiniciar. Continuam abertos nele a entrada, a contingência e a auditoria, para a pessoa ver o que não chegou à nuvem e lançar de novo no computador novo. Um computador trocado não volta a ser usado com a mesma identificação e o mesmo banco.

## Como funciona

A nuvem guarda duas coisas de cada rodeio em operação: a carga que entregou ao Hub no início e cada evento exatamente como chegou. O computador novo importa a carga e reaplica os eventos na ordem, com as mesmas funções que a operação usa, tudo em uma transação. Se um evento não puder ser refeito, ele para e diz qual.

A carga pode ter sido guardada por uma versão anterior do sistema. A nuvem completa o que faltava nela com o valor padrão da coluna, sem mudar o que está guardado, e confere se consegue lê-la **antes** de liberar a troca. Se não conseguir, o painel recusa a troca e o computador antigo continua valendo.

**Ao criar uma migração:** coluna nova em tabela que vai na carga precisa ter valor padrão ou aceitar nulo; sem isso, a troca de um rodeio que já começou é recusada. Migração que preenche linhas antigas não alcança as cargas já guardadas: um rodeio que estava em andamento quando a 0017 entrou, se for refeito em outro computador, mostra no parque como ainda a cair o cartão que já caiu antes do início; o fechamento final, que é o da nuvem, fica certo. Coluna nova em `competidores` pede também que os eventos antigos do balcão, que levam a linha inteira, continuem aceitos (`cadastroSchema`, em `apps/api/src/inscricoes/balcao.ts`). O mesmo vale para `pre_inscricoes_fila` e o reenvio de códigos (`apps/api/src/sync/reenvio.ts`).

O computador do parque não muda de versão com rodeio em andamento, mas a nuvem pode mudar. Ele continua recebendo pré-filas e pagamentos online e deixa de lado as colunas que ainda não conhece. Já para carregar ou refazer um rodeio, ele precisa conhecer tudo: se não conhecer, nada é gravado, e a mensagem manda rodar `sudo campeira atualizar`. Por isso, atualize o reserva sempre que a nuvem for atualizada.

- **Dados pessoais.** As duas cópias têm CPF e telefone. A nuvem apaga as duas quando o rodeio termina, o caixa fecha e os prêmios são pagos. Recibos, auditoria e resultados ficam.
- **Códigos.** As inscrições de balcão pulam para outro milhar (`SEC-0131` é seguido de `SEC-1001`). Assim, um comprovante que o antigo imprimiu e a nuvem não conhece nunca se repete em outra pessoa.
- **Solicitação repetida.** Armada reenviada recebe a mesma resposta que o antigo daria. Outros pedidos já gravados respondem que estavam gravados quando o computador foi trocado.
- **Outra perda.** Se o novo também se perder, faça outra troca. Cada computador recebe uma identificação própria, que nunca se repete.

| Rota | Onde | Quem | O que faz |
| :--- | :--- | :--- | :--- |
| `GET /api/v1/rodeios/:id/hub` | Nuvem | Patrão, diretor campeiro | Computador em uso, até onde a nuvem recebeu, trocas feitas e o que impede a troca. |
| `POST /api/v1/rodeios/:id/trocar-hub` | Nuvem | Patrão, diretor campeiro | Registra a troca, com motivo e o último registro que a pessoa viu. Vai para a auditoria como `TROCAR_HUB`. |
| `GET /api/v1/sync/recuperacao/:rodeioId` e `/eventos?desde=` | Nuvem | Credencial do Hub, só o computador que assumiu | Entrega a carga e os eventos, em páginas de 200. |
| `POST /api/v1/sync/recuperar/:rodeioId` | Hub | Credencial do Hub | Refaz o rodeio. É o que o comando chama. |

A autoridade do rodeio continua imutável no banco, com uma única saída: uma troca registrada e assinada. O registro da troca não pode ser alterado nem apagado.

## Limites

- **Só vale para rodeio iniciado depois desta versão.** Antes dela, a nuvem não guardava a carga nem os eventos. A tela avisa quando é o caso.
- **Um computador por rodeio.** Se o antigo comandava dois rodeios, cada um pede a própria troca, para um computador diferente.
- **Equipe.** O que mudou na nuvem depois do início, como um PIN, não chega ao computador novo. Ele volta com o que o antigo tinha.
- **Data de cadastro.** A data em que uma pessoa foi cadastrada pode vir com o horário da nuvem, e não o do balcão.
- **O pré-voo não é refeito.** Impressora, tablets e rede precisam ser conferidos à mão no computador novo.
- **Não foi ensaiado com notebooks, tablets e rede reais.** No computador instalado à mão, a cópia do certificado do Caddy também não foi testada.

## O que foi testado

| Teste | O que prova |
| :--- | :--- |
| `apps/api/test/troca-hub.test.ts` | O banco refeito sai igual ao perdido, tabela por tabela. Papéis, registro novo no meio da conferência, identificação repetida, falha no meio, segunda perda, troca antes do primeiro registro, carga guardada por versão anterior, carga ilegível, reserva em versão anterior à da nuvem e a hora de apagar as cópias. |
| `apps/api/test/online-durante-rodeio.test.ts` | Pré-fila e pagamento online chegam ao parque mesmo com a nuvem em versão mais nova. |
| `apps/api/test/segundo-rodeio.test.ts` | O mesmo Hub com dois rodeios: a troca de um não mistura o outro. |
| `apps/hub-lan/test/troca-do-computador.test.ts` | Dois processos reais do Hub. O antigo cai sem internet, o novo assume, os aparelhos esperam enquanto ele está vazio e seguem com a mesma sessão, e o antigo, religado, não manda mais. Também a cópia do banco para outro computador, sem perda. |
| `apps/hub-lan/test/chaos-parity.test.ts` | O rodeio de 1.200 armadas refeito em outro computador, com queda de energia no meio. Levou 6,4 segundos para 1.604 registros na máquina de testes. |
| `apps/web/test/e2e/troca-do-computador.mjs` | O caminho completo pelas telas, com o tablet do jurado aberto. |
| `apps/web/test/e2e/instalacao.mjs` | A troca entre duas máquinas instaladas com um comando: o reserva assume o endereço, e o tablet continua aberto na mesma página, com o mesmo certificado. |
