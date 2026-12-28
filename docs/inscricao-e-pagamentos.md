# Inscrição online e pagamentos

A nuvem recebe inscrições e pagamentos online enquanto o rodeio está em `INSCRICOES_ABERTAS`. Quando o Hub assume o rodeio, a nuvem continua registrando o dinheiro que chega, mas não altera mais nenhuma inscrição.

## Rotas (prefixo `/api/v1`)

| Rota | O que faz |
| :--- | :--- |
| `GET /publico/rodeios/:slug` | Dados públicos do rodeio, provas, categorias, preço final em cada forma de pagamento, motivo do bloqueio do cartão e texto do termo. Nenhum nome, documento ou contato de competidor. |
| `POST /publico/rodeios/:slug/checkout` | Cria a inscrição (`ON-0001`), o lançamento financeiro e a cobrança. |
| `GET /publico/rodeios/:slug/cobrancas/:inscricaoId` | Situação da cobrança. Só quem tem o identificador da inscrição consulta; a resposta não traz dado pessoal. |
| `POST /publico/rodeios/:slug/pre-fila` | Guarda a equipe e devolve um código de quatro letras, válido por 12 horas, para pagar no balcão. Funciona também com o rodeio em andamento, enquanto a modalidade aceita inscrição. |
| `POST /publico/rodeios/:slug/recompra` | Com o código da equipe e o CPF de um integrante, gera o código para pagar a recompra no balcão. |
| `POST /financeiro/webhooks/:provider` | Aviso do provedor de pagamento, `asaas`, `mercado-pago` ou `sandbox`. |

## Como a cobrança é criada

1. Uma transação grava inscrição, equipe, lançamento `PENDENTE`, cobrança `CRIANDO` e o recibo da solicitação.
2. A API pede a cobrança ao provedor, fora da transação. Uma reserva de 45 segundos impede dois pedidos simultâneos. Repetir o pedido recupera a cobrança que já existe no provedor; criar uma nova no cartão só vale enquanto o cartão está no prazo, e nunca quando uma parcela do plano já teve aviso.
3. Se o provedor falhar, a inscrição fica guardada e a resposta é HTTP 502. A mesma solicitação pode ser repetida: antes de criar, a API procura no provedor uma cobrança com a mesma referência.

O competidor aceita o termo e declara ciência de que não há reembolso depois do início da prova. Versão, data e IP do aceite ficam na inscrição e na pré-fila. Nome e CPF do pagador vão ao provedor e não são gravados.

O valor cobrado soma a taxa da plataforma (só no modelo `SPLIT_COM_PISO`) e a taxa prevista do provedor quando a entidade repassa as taxas. O repasse da entidade é um valor fixo em centavos; a diferença entre a taxa prevista e a real fica com a plataforma. No Mercado Pago é o contrário: a parte da plataforma é a fixa, e o CTG recebe o resto depois da taxa. O lançamento guarda o que cada um recebeu de verdade.

Se o CPF já tem cadastro com primeiro nome, nascimento, gênero ou responsável diferente, o portal recusa com a mesma mensagem de um dado inválido, para não confirmar o que existe no cadastro. A correção é feita pela secretaria. Acento, maiúscula e sobrenome a mais ou a menos não contam como diferença.

Cadastro que só existe por causa de inscrição online vencida e nunca paga não segura o CPF: a próxima inscrição online da pessoa grava os dados dela no lugar. A inscrição antiga continua registrada. Uma inscrição paga, mesmo em parte, feita no balcão, com check-in ou ainda no prazo faz o cadastro valer.

O cadastro com autorização de um responsável só muda na secretaria. A autorização registrada é a prova do aceite, e nenhuma inscrição online a substitui. O portal também recusa a mudança que deixaria outra inscrição da pessoa, em rodeio que ainda não terminou, fora da idade, do gênero ou da autorização que a prova exige.

Antes de começar o rodeio, e de novo antes de o computador do parque assumir, a nuvem confere se cada integrante tem a data de nascimento e a autorização que a prova exige, com a mesma regra do banco do parque (`apps/api/src/inscricoes/elegibilidade.ts`). Se faltar em alguma inscrição, mesmo cancelada, nada começa e a mensagem traz os códigos. Mudar a data de início passa pela mesma conferência.

Quando há menor na equipe, a hora do aceite do responsável é a do servidor, no checkout e na pré-fila. Aceite de versão antiga do termo é recusado com HTTP 409, e a pessoa lê e aceita o texto atual.

## Formas de pagar

O Pix à vista vale sempre. As outras formas nascem desligadas, e a entidade liga cada uma nos dados do rodeio:

| Forma | Como funciona | Quando a equipe fica inscrita |
| :--- | :--- | :--- |
| `UNICA` | Um Pix, ou o cartão à vista | Quando o pagamento entra |
| `PIX_DIVIDIDO` | Um código por integrante, cada um com o seu pagador. Só em prova de equipe | Quando todos pagam |
| `PIX_PARCELADO` | Um código por mês, em até 6. Só aparecem as opções que terminam antes do rodeio | Depois da última parcela |
| `CARTAO_PARCELADO` | Até 6 vezes, em uma página só do provedor. Segue a mesma trava de dias do cartão à vista | Quando o cartão é aprovado |

- Cada parte é um lançamento próprio (`parcela_numero` de `parcela_total`), com cobrança, aviso e estorno próprios. No Pix, a soma das partes dá exatamente o preço, e os centavos que sobram ficam nas primeiras. No cartão todas as parcelas são iguais, arredondadas para cima.
- Com uma parte paga, a inscrição fica `PARCIAL` e o competidor vê `PAGA_EM_PARTE`. Ela não entra no sorteio.
- Cada código Pix paga a sua taxa do provedor. Quem arca com ela é a mesma escolha de sempre, a do repasse de taxas da entidade.
- O navegador manda o valor que mostrou. Se o preço mudou nesse meio tempo, o serviço recusa e a tela mostra o novo.
- **O cartão parcelado cai aos poucos:** o provedor deposita uma parcela a cada 32 dias, sem antecipação. A parcela aprovada fica paga; `disponivel_em` só é preenchido quando o dinheiro cai. O [fechamento financeiro](fechamento-financeiro.md) separa quanto do saldo ainda vai cair.

**No Mercado Pago**, o Pix aparece na nossa página quando vence em até 29 dias. O Pix mais longo e o cartão abrem a página dele. O cartão é uma cobrança só: a direção define até quantas vezes, o laçador escolhe lá e paga os juros, e o dinheiro do CTG não cai aos poucos. O portal pede o e-mail de quem paga, que vai ao Mercado Pago e não é gravado. A página dele também aceita saldo em conta, que não pode ser retirado.

### Quando falta uma parte

Nada é devolvido sozinho. Com o Hub no comando, a equipe paga em parte aparece para a secretaria, que decide: `COMPLETAR`, recebendo no caixa o que falta do preço da inscrição, ou `DEVOLVER`. Os códigos que ficaram abertos no provedor continuam pagáveis. Se um deles entrar depois, o fechamento avisa `PAGAMENTO_A_MAIS` com o valor a devolver.

### Lotes de preço

Cada prova aceita lotes com data final e preço da equipe pela internet. Vale o primeiro lote ainda aberto no dia, no horário de Brasília; depois do último, o preço normal. O preço da secretaria e o da categoria com valor próprio não mudam. Quem já gerou a cobrança mantém o preço dela.

## O que cada aviso provoca

| Aviso | Sem Hub no comando | Com Hub no comando |
| :--- | :--- | :--- |
| Pago, valor correto | Lançamento e inscrição ficam pagos (`APLICADO`) | Só o lançamento fica pago (`AGUARDANDO_HUB`) |
| Pago, valor diferente | Nada muda (`CONFERIR`) | Nada muda (`CONFERIR`) |
| Pago depois do rodeio encerrado | Só o lançamento fica pago (`APLICADO`), e o fechamento lista a devolução devida | Igual |
| Estorno total | Novo lançamento `ESTORNO`; o original fica `ESTORNADO`, e a inscrição também | Só os lançamentos (`AGUARDANDO_HUB`) |
| Estorno parcial | `CONFERIR`. A cobrança continua `PAGO` e guarda quanto já voltou em `estornado_centavos`, que sai do crédito por chuva, e quanto disso saiu do CTG em `estornado_entidade_centavos`, que sai do saldo | Igual |
| Aviso de pagamento ou de dinheiro liberado com valor diferente do cobrado | `CONFERIR`, sem mudar o lançamento | `CONFERIR` |
| Contestação de cartão, baixa manual em dinheiro, segunda cobrança para a mesma inscrição | `CONFERIR` | `CONFERIR` |
| Cobrança cancelada | Cobrança e inscrição canceladas | Só a cobrança (`AGUARDANDO_HUB`) |

Cada aviso é gravado uma vez em `webhooks_gateway`, que não aceita edição nem exclusão. O mesmo aviso repetido responde `REPETIDO`. Dois eventos diferentes para o mesmo dinheiro (confirmado e recebido) contam um pagamento.

## O que chega depois que o rodeio começou

Quando o Hub assume, o checkout online fecha. Duas coisas ainda nascem na nuvem: o código de pré-fila e o dinheiro de cobranças abertas antes. A nuvem anota cada uma em um diário numerado (`entradas_hub`), na mesma transação que grava o registro. O Hub lê esse diário a cada ciclo de sincronização, em lotes de 50, por `GET /sync/entradas/:rodeioId?desde=N`, com a credencial de sincronização. Só o Hub com autoridade sobre o rodeio recebe resposta; os outros recebem HTTP 403. A mesma resposta diz se o quadro social vindo do GestãoCTG ainda está liberado; quando não está, o Hub apaga a cópia dele ([Ligação com o GestãoCTG](ligacao-gestaoctg.md)).

Cada leitura traz o estado atual do registro. Repetir não muda nada, e uma queda no meio não perde nada: o Hub guarda até onde leu (`entradas_hub_cursores`), e esse número nunca volta. Uma falha de leitura não segura o envio dos eventos da cancha.

**Pagamento tardio não põe equipe na prova, e estorno não tira.** O Hub mostra o caso e uma pessoa decide:

| Situação | Ações | Quem decide |
| :--- | :--- | :--- |
| Pago em parte quando o rodeio começou | `COMPLETAR` ou `DEVOLVER` | Secretaria |
| Pago depois do início, inscrição pendente | `INCLUIR` ou `DEVOLVER` | Secretaria |
| Estornado depois do início, equipe já inscrita | `RETIRAR` ou `MANTER` | Diretor campeiro ou patrão |

- `GET /rodeios/:id/inscricoes/online-pendentes` lista os casos com equipe, valor, lugar previsto na fila e outras inscrições pagas da mesma equipe.
- `POST /rodeios/:id/inscricoes/:inscId/decisao-online` registra a decisão. `DEVOLVER`, `RETIRAR` e `MANTER` exigem motivo. Tudo vai para a auditoria.
- `INCLUIR` segue as regras do balcão: antes do sorteio, ou na primeira volta com porteira aberta, com o mesmo aviso de descanso reduzido.
- `RETIRAR` só existe para equipe que ainda não entrou em nenhuma ordem de chamada.
- O sorteio da primeira volta é recusado enquanto houver pagamento sem decisão naquela modalidade.

Enquanto ninguém decide, o competidor vê `PAGA_AGUARDANDO_SECRETARIA`. Depois de `DEVOLVER`, vê `PAGA_A_DEVOLVER`. **A devolução do dinheiro é feita no painel do provedor.** Quando o aviso de estorno chega, a situação muda para `ESTORNADA`.

### Recompra pelo celular

A SPEC (7.1) prevê a rota de recompra para secretaria e público. A inscrição é do Hub, então a rota pública não vende: ela confere a regra com o que a nuvem já sabe e entrega um código, que a secretaria cobra no balcão. O Hub confere tudo de novo. Código de equipe e CPF que não combinam recebem a mesma resposta de uma equipe inexistente, com limite de 10 tentativas por minuto. Se o Hub estiver sem internet, a nuvem pode ainda não saber da eliminação e recusar; nesse caso a recompra é feita direto no balcão.

## Configuração

As variáveis estão em `.env.example`. Sem `PAYMENT_PROVIDER`, o portal mostra o rodeio e informa que o pagamento online não está disponível. `SANDBOX` não movimenta dinheiro, aparece como demonstração em toda resposta e não sobe com `NODE_ENV=production`.

`TRUSTED_PROXIES` precisa listar o proxy HTTPS da nuvem. Sem isso, o IP do aceite e o limite de tentativas usam o endereço do proxy. O Hub confia só na própria máquina, onde o Caddy atende.

No Mercado Pago, o endereço é `https://<api>/api/v1/financeiro/webhooks/mercado-pago` e a assinatura é a de `MERCADO_PAGO_WEBHOOK_SECRET`. No Asaas, o webhook deve usar o token de `ASAAS_WEBHOOK_TOKEN` e o endereço `https://<api>/api/v1/financeiro/webhooks/asaas`. A entidade só recebe online com a conta dela aprovada ou provada, o que o patrão faz pela tela: veja [conta de recebimento](conta-de-recebimento.md).

## Limites conhecidos

- **Nem o Asaas nem o Mercado Pago reais foram exercitados.** Os testes usam um servidor local escrito a partir da documentação pública. Antes de vender, é preciso repetir o fluxo com as credenciais de teste do provedor escolhido e depois com um pagamento real de valor baixo.
- **O texto do termo é provisório** (`TERMO_INSCRICAO`, versão 1). A organização e o jurídico precisam validar. Texto novo exige versão nova.
- **No Asaas real, ainda falta provar no parcelado:** se cada parcela repete a referência da compra, se a página da primeira cobrança paga o plano inteiro, como a taxa fixa se reparte entre as parcelas e como sai a devolução do plano. O valor mínimo por cobrança também não foi conferido.
- As taxas em `.env.example` são exemplos. Use as do contrato da entidade.
- O QR Code do Pix no Asaas continua pagável depois do vencimento. Por isso o pagamento tardio é tratado como caso normal, não como erro.
- **Atualize a nuvem antes do Hub.** O evento `INSCRICAO_ONLINE_DECIDIDA` é novo; uma nuvem antiga o recusa e a fila do Hub para até ela ser atualizada.
- Um segundo pagamento para inscrição já cancelada ou devolvida não abre decisão nova. Ele fica no lançamento e aparece como valor a devolver no [fechamento financeiro](fechamento-financeiro.md).
- `CONFERIR` exige que a tesouraria olhe no painel do provedor e dê baixa com motivo, pelo [fechamento financeiro](fechamento-financeiro.md). A rota existe; a tela é da Etapa 5.

## O que foi testado

`apps/api/test/pagamento-facilitado.test.ts` cobre a venda em cada forma e os lotes; `mercado-pago.test.ts`, a venda, os avisos e a renovação no Mercado Pago imitado; `asaas.test.ts`, o parcelamento no Asaas imitado, com resposta perdida e avisos fora de ordem; `pagamento-em-partes-hub.test.ts`, a diferença recebida no caixa, a devolução e o pagamento a mais, com nuvem e Hub conferidos. No navegador, `pnpm --filter @gestao-campeira/web test:e2e:pagamento` vai do cadastro até a secretaria.

`apps/api/test/checkout.test.ts` cobre a venda e os avisos antes do início. `apps/api/test/online-durante-rodeio.test.ts` roda nuvem e Hub reais, com bancos LibSQL em arquivo, e compara os dois lados depois de cada caso: código criado após o início, pagamento tardio incluído antes do sorteio e durante a volta, devolução, estorno com e sem equipe na ordem, recompra pelo celular, leitura em lotes, acesso sem autoridade e evento adulterado. `apps/hub-lan/test/sync.test.ts` derruba a conexão de leitura de verdade e confirma que os eventos continuam saindo.
