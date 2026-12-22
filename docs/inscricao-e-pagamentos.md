# Inscrição online e pagamentos

A nuvem recebe inscrições e pagamentos online enquanto o rodeio está em `INSCRICOES_ABERTAS`. Quando o Hub assume o rodeio, a nuvem continua registrando o dinheiro que chega, mas não altera mais nenhuma inscrição.

## Rotas (prefixo `/api/v1`)

| Rota | O que faz |
| :--- | :--- |
| `GET /publico/rodeios/:slug` | Dados públicos do rodeio, provas, categorias, preço final em cada forma de pagamento, motivo do bloqueio do cartão e texto do termo. Nenhum nome, documento ou contato de competidor. |
| `POST /publico/rodeios/:slug/checkout` | Cria a inscrição (`ON-0001`), o lançamento financeiro e a cobrança. |
| `GET /publico/rodeios/:slug/cobrancas/:inscricaoId` | Situação da cobrança. Só quem tem o identificador da inscrição consulta; a resposta não traz dado pessoal. |
| `POST /financeiro/webhooks/:provider` | Aviso do provedor de pagamento, `asaas` ou `sandbox`. |

## Como a cobrança é criada

1. Uma transação grava inscrição, equipe, lançamento `PENDENTE`, cobrança `CRIANDO` e o recibo da solicitação.
2. A API pede a cobrança ao provedor, fora da transação. Uma reserva de 45 segundos impede dois pedidos simultâneos.
3. Se o provedor falhar, a inscrição fica guardada e a resposta é HTTP 502. A mesma solicitação pode ser repetida: antes de criar, a API procura no provedor uma cobrança com a mesma referência.

O competidor aceita o termo e declara ciência de que não há reembolso depois do início da prova. Versão, data e IP do aceite ficam na inscrição e na pré-fila. Nome e CPF do pagador vão ao provedor e não são gravados.

O valor cobrado soma a taxa da plataforma (só no modelo `SPLIT_COM_PISO`) e a taxa prevista do provedor quando a entidade repassa as taxas. O repasse da entidade é um valor fixo em centavos; a diferença entre a taxa prevista e a real fica com a plataforma.

Se o CPF já tem cadastro com nascimento, gênero ou responsável diferente, o portal recusa com a mesma mensagem de um dado inválido, para não confirmar o que existe no cadastro. A correção é feita pela secretaria.

## O que cada aviso provoca

| Aviso | Sem Hub no comando | Com Hub no comando |
| :--- | :--- | :--- |
| Pago, valor correto | Lançamento e inscrição ficam pagos (`APLICADO`) | Só o lançamento fica pago (`AGUARDANDO_HUB`) |
| Pago, valor diferente | Nada muda (`CONFERIR`) | Nada muda (`CONFERIR`) |
| Pago depois do rodeio encerrado | Só o lançamento fica pago (`CONFERIR`) | Igual |
| Estorno total | Novo lançamento `ESTORNO`; o original fica `ESTORNADO`, e a inscrição também | Só os lançamentos (`AGUARDANDO_HUB`) |
| Estorno parcial, contestação de cartão, baixa manual em dinheiro, segunda cobrança para a mesma inscrição | `CONFERIR` | `CONFERIR` |
| Cobrança cancelada | Cobrança e inscrição canceladas | Só a cobrança (`AGUARDANDO_HUB`) |

Cada aviso é gravado uma vez em `webhooks_gateway`, que não aceita edição nem exclusão. O mesmo aviso repetido responde `REPETIDO`. Dois eventos diferentes para o mesmo dinheiro (confirmado e recebido) contam um pagamento.

## Configuração

As variáveis estão em `.env.example`. Sem `PAYMENT_PROVIDER`, o portal mostra o rodeio e informa que o pagamento online não está disponível. `SANDBOX` não movimenta dinheiro, aparece como demonstração em toda resposta e não sobe com `NODE_ENV=production`.

`TRUSTED_PROXIES` precisa listar o proxy HTTPS da nuvem. Sem isso, o IP do aceite e o limite de tentativas usam o endereço do proxy. O Hub confia só na própria máquina, onde o Caddy atende.

No Asaas, o webhook deve usar o token de `ASAAS_WEBHOOK_TOKEN` e o endereço `https://<api>/api/v1/financeiro/webhooks/asaas`. A entidade só recebe online com subconta aprovada (`kyc_subconta_aprovado`) e carteira informada.

## Limites conhecidos

- **O Asaas real não foi exercitado.** Os testes usam um servidor local escrito a partir da documentação pública. Antes de vender, é preciso repetir o fluxo com uma chave do sandbox do Asaas e depois com um pagamento real de valor baixo.
- **O texto do termo é provisório** (`TERMO_INSCRICAO`, versão 1). A organização e o jurídico precisam validar. Texto novo exige versão nova.
- As taxas em `.env.example` são exemplos. Use as do contrato da entidade.
- O QR Code do Pix no Asaas continua pagável depois do vencimento. Por isso o pagamento tardio é tratado como caso normal, não como erro.
- `CONFERIR` exige decisão da tesouraria. O aviso fica registrado, mas a tela de conferência ainda não existe.
