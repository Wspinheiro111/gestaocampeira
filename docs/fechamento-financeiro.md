# Fechamento financeiro

Prestação de contas do rodeio para o patrão e a tesouraria (SPEC 7.1): o que entrou online e no balcão, o que saiu em prêmios e estornos, o piso da plataforma e o que ainda falta resolver.

| Rota | Quem | Onde | Efeito |
|---|---|---|---|
| `GET /relatorios/rodeios/:id/fechamento-financeiro` | Patrão, tesoureiro | Hub e nuvem | Fechamento em JSON. Com `?formato=csv` ou `?formato=pdf`, o arquivo. Não grava nada. |
| `POST .../fechamento-financeiro/avisos/:avisoId/conferir` | Patrão, tesoureiro | Nuvem | Dá baixa, com motivo, em um aviso do provedor de pagamento. |
| `POST .../fechamento-financeiro/enviar-erp` | Patrão, tesoureiro | Nuvem | Envia os totais ao sistema de gestão da entidade. |

As duas rotas `POST` são extensões: a SPEC pede o aviso ao ERP, mas não diz quando ele sai, e não prevê a baixa.

## Situação

| Situação | Quer dizer |
|---|---|
| `PARCIAL` | Ainda pode mudar: o rodeio não acabou, ou o relatório saiu do Hub. |
| `CONFERIR` | O rodeio acabou, mas algum aviso ainda pede ação. |
| `FECHADO` | O rodeio acabou e nada ficou pendente. |

**O relatório final é o da nuvem.** Depois do encerramento, o Hub não recebe mais os pagamentos e estornos online, por isso o dele é sempre `PARCIAL`. O da nuvem mostra em `dados_do_hub_ate` quando chegou o último registro da cancha. Enquanto o rodeio está em andamento e tudo foi sincronizado, os dois dão os mesmos números.

## Como o saldo é calculado

O fechamento usa regime de caixa: conta o que foi pago, não o que foi combinado.

- **Realizado** = inscrições online sem as taxas e sem os estornos + inscrições na secretaria + patrocínios − prêmios pagos.
- **Previsto** = realizado − prêmios assinados e não pagos − piso a completar − pagamentos online a devolver.

Detalhes que mudam a leitura:

- **Estorno.** O pagamento original continua como entrada e o estorno entra como saída. O split de um pagamento estornado não abate o piso.
- **Devolução parcial.** O pagamento continua como entrada, e só o que saiu da entidade abate o saldo, sem esperar a baixa. No Mercado Pago, a devolução é repartida na proporção de cada parte; no Asaas, vale o que ele diz ter tirado do repasse do CTG. O CSV mostra o valor já descontado em "Efeito no saldo". O split desse pagamento continua contando inteiro para o piso.
- **Piso.** Só no modelo `SPLIT_COM_PISO`: `max(0, piso − split retido online)`. É um compromisso com a plataforma, então aparece no previsto e não no realizado. Continua sendo calculado em rodeio cancelado por chuva; se a entidade ficará isenta nesse caso é decisão comercial.
- **Crédito de chuva** não movimenta dinheiro. O valor entrou no rodeio em que a inscrição foi paga. Gerados e usados aparecem à parte.
- **Diferença de caixa** (contado menos esperado) aparece no turno e nos avisos, mas não altera o saldo.
- **Cartão online** conta quando o provedor confirma o pagamento. O repasse para a conta da entidade pode acontecer depois. No parcelado, cai uma parcela a cada 32 dias. A tela e o PDF mostram quanto do saldo realizado ainda não caiu (`a_cair_centavos`).
- **A devolver** é a parte da entidade. Quem pagou recebe de volta o total cobrado, e a devolução é feita no painel do provedor.

O CSV traz um lançamento por linha, e a soma da coluna "Efeito no saldo" é o saldo realizado. Nenhum dos formatos traz nome ou CPF de competidor: a inscrição aparece pelo código. O nome de quem operou o caixa aparece no JSON e no PDF.

## Avisos

| Código | Pede ação | Como some |
|---|---|---|
| `PAGAMENTO_SEM_DECISAO` | Sim | A secretaria inclui a equipe ou marca a devolução. |
| `PAGAMENTO_A_DEVOLVER` | Sim | O provedor confirma o estorno. |
| `PAGAMENTO_A_MAIS` | Sim | A tesouraria devolve o que passou do preço ou, depois da chuva, do que virou crédito. |
| `ESTORNO_SEM_DECISAO` | Sim | A comissão mantém ou retira a equipe. |
| `ESTORNO_EQUIPE_COMPETIU` | Não | Informação: a inscrição consta como paga e o dinheiro voltou. |
| `PROVEDOR_CONFERIR` | Sim | A tesouraria confere no painel do provedor e dá baixa com motivo. |
| `PREMIO_A_PAGAR` | Sim | O prêmio é pago no caixa, que continua abrindo depois do encerramento. |
| `TURNO_ABERTO` | Sim | O turno é fechado. |
| `DIFERENCA_CAIXA` | Não | Informação. |

A baixa não altera nenhum lançamento nem o aviso original. Ela fica na auditoria (`CONFERIR_AVISO_PAGAMENTO`) com quem conferiu, quando e por quê. Se a conferência mostrar que falta dinheiro no sistema, isso não é corrigido por aqui.

## Envio ao ERP

O envio é um ato de alguém, nunca automático, e só depois que o rodeio acaba. O conteúdo é o fechamento com `tipo: "fechamento_financeiro"` e `versao: 1`, sem o nome dos operadores de caixa.

O pedido segue o formato [Standard Webhooks](https://www.standardwebhooks.com/): `webhook-id`, `webhook-timestamp` e `webhook-signature` (`v1,` seguido do HMAC-SHA256 em base64 de `id.timestamp.corpo`). A chave do HMAC são os bytes do texto em `EXTERNAL_ERP_WEBHOOK_SECRET`; uma biblioteca pronta que espera segredo no formato `whsec_` com base64 precisa receber `whsec_` + o texto em base64.

- O destino é o endereço da entidade (`tenants.webhook_erp_url`) ou, sem ele, `EXTERNAL_ERP_WEBHOOK_URL`. Precisa ser HTTPS. Só o endereço padrão da instalação aceita a própria máquina, para teste.
- O patrão cadastra o endereço da entidade em **Preparar o rodeio > Fechamento** (`POST /rodeios/:id/erp`), com motivo. Ele só alcança a internet: rede interna é recusada no cadastro e de novo no envio, quando o nome vira endereço IP. Depois de gravado, a tela e a auditoria mostram só o servidor, porque o link pode levar uma chave.
- Qualquer resposta 2xx conta como recebido. Redirecionamento não é seguido. O limite é de 15 segundos.
- Se o ERP recusar ou não responder, a rota devolve HTTP 502 e nada é marcado. Repetir com o mesmo `client_mutation_id` manda o mesmo `webhook-id`, para o ERP descartar uma cópia que já tenha recebido.
- Uma solicitação nova manda a posição atual com outro identificador. O ERP deve ficar com a mais recente (`enviado_em`).

## Limites conhecidos

- **Nenhum ERP real foi exercitado.** O teste usa um servidor HTTP local. O formato do conteúdo é nosso; o GestãoCTG ou outro sistema precisa saber lê-lo.
- O segredo do ERP é um só para a instalação. Entidades diferentes com ERPs diferentes dividem a mesma chave.
- `PATROCINIO` entra na conta, mas ainda não existe tela nem rota para lançar.

## O que foi testado

`packages/engines/test/fechamento.test.ts` cobre o piso (cenário 19 da SPEC), o saldo e a soma por origem e modalidade. `apps/api/test/fechamento.test.ts` leva um rodeio do início ao fim na nuvem e no Hub reais e compara os dois: pagamento antes e depois do início, inclusão, devolução, estorno, balcão, prêmio, diferença de caixa, encerramento, baixa e pagamento depois do fim. Também cobre o rodeio cancelado por chuva. `apps/api/test/fechamento-erp.test.ts` confere a assinatura, a recusa, o desvio, a queda da conexão e a repetição contra um servidor HTTP local.
