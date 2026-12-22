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

- Inscrição cujo dinheiro já foi estornado ao pagador.
- Pagamento online que chegou durante o rodeio e ainda espera decisão da secretaria. É preciso incluir a equipe ou marcar a devolução antes.
- Armadas que ainda estão nos tablets: depois da conversão o Hub não aceita mais julgamento.

## O que fica gravado

- A inscrição passa a `CONVERTIDO_CREDITO` e não muda mais de situação nem de valor.
- O pagamento original continua `PAGO`, porque o dinheiro entrou de fato e continua com a entidade. A conversão entra como um lançamento novo, `CREDITO_CHUVA`, sem turno de caixa, para o caixa do dia não mudar.
- Um crédito por integrante, ligado à inscrição de origem. O banco só aceita o crédito se houver auditoria com PIN no mesmo instante, e recusa alterar valor, titular ou origem, apagar ou usar duas vezes.
- A nuvem não recebe a lista de créditos. O evento leva a decisão, os totais e uma conferência; a nuvem refaz a conta com as próprias inscrições e recusa o evento se o resultado for diferente. Assim um rodeio grande não estoura o tamanho do lote de sincronização.

**Depois do cancelamento** o caixa continua abrindo e fechando turno, e os prêmios já assinados continuam podendo ser pagos.

**Estorno que chega depois da conversão.** O crédito pode já ter sido usado. O sistema registra a saída do dinheiro, não mexe na inscrição nem no crédito, e deixa o aviso como `CONFERIR` para a tesouraria resolver com o competidor.
