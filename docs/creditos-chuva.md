# Créditos por chuva

Quando o rodeio é cancelado pelo tempo, a entidade não devolve dinheiro: transforma cada inscrição paga em crédito para os integrantes usarem em outra inscrição dela (SPEC 2.3 e 7.1).

## Converter

| Rota | Quem | Efeito |
|---|---|---|
| `GET /rodeios/:id/converter-creditos-chuva` | Patrão, tesoureiro | Prévia: modalidades com inscrição paga, quantos créditos e quanto valem, alertas e a versão que precisa voltar na assinatura. Não grava nada. |
| `POST` no mesmo caminho | Patrão, tesoureiro, com PIN e motivo | Converte as modalidades escolhidas e cancela o rodeio (`CANCELADO_CHUVA`). |
| `GET /rodeios/:id/creditos` | Patrão, tesoureiro | Lista interna de quem tem crédito por causa deste rodeio, com nome, valor e situação. Sem CPF nem telefone. |

**Onde assinar.** Com o rodeio no Hub, só o Hub converte; a nuvem responde 409, porque pode estar atrasada em relação às inscrições do balcão. Se a chuva veio antes de o Hub assumir, a conversão é feita direto na nuvem.

**Decisão explícita por modalidade.** O corpo traz `converter: true` ou `false` para cada modalidade com inscrição paga. Faltou uma, ou a prévia mudou desde a conferência, a assinatura é recusada. Modalidade que já tem campeão, acordo de racha ou prêmio assinado não converte. Isso vale também para a modalidade por forças em que só uma delas terminou: a SPEC não diz como dividir a inscrição entre forças, então a conversão parcial não existe.

**Quanto cada um recebe.** O valor da inscrição, sem as taxas do pagamento online, dividido em partes iguais entre os integrantes. A soma é sempre igual ao que foi pago; o centavo que não divide fica com quem está em primeiro na equipe. Inscrição de cortesia (valor zero) não gera crédito.

**O que não converte, e a prévia avisa**

- O que já voltou ao pagador. Se todo o dinheiro voltou, a inscrição fica de fora. Se voltou uma parte, o que restou pago é dividido por igual entre a equipe, e a prévia avisa. Devolver só o que passou do preço não tira nada do crédito.
- Pagamento online que chegou durante o rodeio e ainda espera decisão da secretaria. É preciso incluir a equipe ou marcar a devolução antes.
- Armadas que ainda estão nos tablets: depois da conversão o Hub não aceita mais julgamento.

## O que fica gravado

- A inscrição passa a `CONVERTIDO_CREDITO` e não muda mais de situação nem de valor.
- O pagamento original continua `PAGO`, porque o dinheiro entrou de fato e continua com a entidade. A conversão entra como um lançamento novo, `CREDITO_CHUVA`, sem turno de caixa, para o caixa do dia não mudar.
- Um crédito por integrante, ligado à inscrição de origem. O banco só aceita o crédito se houver auditoria com PIN no mesmo instante, e recusa alterar valor, titular ou origem, apagar ou usar duas vezes.
- A nuvem não recebe a lista de créditos. O evento leva a decisão, os totais e uma conferência; a nuvem refaz a conta com as próprias inscrições e recusa o evento se o resultado for diferente. Assim um rodeio grande não estoura o tamanho do lote de sincronização.

**Depois do cancelamento** o caixa continua abrindo e fechando turno, e os prêmios já assinados continuam podendo ser pagos.

**Estorno que chega depois da conversão.** O crédito pode já ter sido usado. O sistema registra a saída do dinheiro, não mexe na inscrição nem no crédito, e deixa o aviso como `CONFERIR` para a tesouraria resolver com o competidor e dar baixa no [fechamento financeiro](fechamento-financeiro.md). Vale também para o estorno que a nuvem recebeu antes de saber da conversão: ele entra na lista quando ela sincroniza. A exceção é a devolução do que passou do crédito, como um Pix pago depois de a diferença ser recebida no caixa: o [fechamento](fechamento-financeiro.md) mostra esse valor em `PAGAMENTO_A_MAIS` até ele voltar, e o aviso entra como `APLICADO`.

## Usar o crédito em outra inscrição

O crédito é gasto no balcão, durante o rodeio, por quem está na equipe. A prévia (`POST /rodeios/:id/inscricoes/previa-balcao`) lista os créditos de cada integrante, e a inscrição ou a recompra recebe em `creditos` quais serão usados, na ordem.

| Situação | O que acontece |
|---|---|
| Os créditos cobrem o valor exato | A inscrição fica paga sem outra forma de pagamento. Informar uma é recusado. |
| Os créditos não chegam | A diferença precisa de outra forma de pagamento e entra como um segundo lançamento. |
| O último crédito passa do valor | Ele é dado como usado, e a sobra vira um crédito novo do mesmo titular, ligado ao anterior. O comprovante mostra quanto sobrou. |
| Crédito de quem não está na equipe, já usado, ou que não era necessário | Recusado, sem gravar nada. |

No turno, o crédito aparece separado (`CREDITO`) e não entra no dinheiro esperado na gaveta. A nuvem refaz a conta de cada crédito ao receber a inscrição e recusa o evento que não bater.

O pagamento pelo portal não aceita crédito. O checkout público não comprova que quem digita o CPF é o dono do crédito.

### Reserva por rodeio

Dois Hubs da mesma entidade podem estar sem internet ao mesmo tempo, e o mesmo crédito não pode ser gasto nos dois. Por isso, quando um Hub assume um rodeio, a nuvem reserva para ele todos os créditos livres da entidade. Só esses podem ser gastos naquele rodeio. A reserva termina quando o rodeio é encerrado ou cancelado por chuva.

Consequências:

- Com dois rodeios da entidade ao mesmo tempo, os créditos ficam com o Hub que assumiu primeiro.
- Crédito criado ou devolvido depois que o Hub assumiu o rodeio não aparece nele. Vale do próximo em diante.
- Rodeio que terminou e não foi encerrado segura os créditos. Veja [encerramento](encerramento-do-rodeio.md).
- Se uma inscrição paga com crédito também for cancelada por chuva, o valor é dividido de novo em partes iguais entre os integrantes, mesmo que só um deles tenha usado crédito.
- A inscrição paga com crédito conta no valor arrecadado que serve de referência para prêmio em percentual. O dinheiro entrou no rodeio cancelado, não neste.

## O que foi testado

- `apps/api/test/creditos.test.ts`: conversão com PIN no Hub e na nuvem, assinatura simultânea, evento adulterado, modalidade já decidida e estorno tardio.
- `apps/api/test/segundo-rodeio.test.ts`: nuvem e Hub reais, do cancelamento por chuva até o rodeio seguinte. Uso total, parcial, em dupla, com sobra e na recompra; recusas sem gravação; dois guichês disputando o mesmo crédito; reenvio; caixa; evento adulterado e evento no formato anterior.
- `packages/thermal/test/impressos.test.ts`: comprovante com crédito total, misto e com sobra, nas duas larguras de bobina. Só os bytes: a impressão física não foi verificada.
