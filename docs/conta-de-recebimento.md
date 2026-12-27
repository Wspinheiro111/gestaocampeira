# Conta de recebimento do CTG

O dinheiro da inscrição paga pela internet vai direto para uma conta do Asaas no nome do CTG. Ele não passa pela conta da plataforma. Sem essa conta provada, o portal mostra **Inscrição só na secretaria do rodeio** e nada é cobrado.

## O caminho do patrão, em `/painel/ctg`

1. **Abrir a conta do CTG**, com os dados que o Asaas pede, ou **O CTG já tem conta no Asaas**, com o Wallet ID. As duas opções pedem a senha do patrão outra vez.
2. **Acompanhar a aprovação.** O Asaas manda um e-mail para o CTG criar a senha e enviar os documentos no painel dele. A tela mostra o que falta e muda sozinha quando o aviso do Asaas chega.
3. **Fazer a cobrança de teste.** É um Pix de verdade, de R$ 5,00, pelo mesmo caminho da inscrição. Pago o Pix, a tela diz se a parte do CTG chegou e quanto o Asaas ficou de taxa.

| Conta | Passa a cobrar quando |
| :--- | :--- |
| Aberta por aqui | O Asaas aprova. O teste é conferência. |
| Que o CTG já tinha | O teste é pago e a parte do CTG chega a ela. |

Trocar de conta pede motivo e **para a venda pela internet** até a conta nova ser aprovada ou provada. A anterior fica no histórico. Pix que já estava aberto continua indo para a conta da época.

A administração vê a situação na ficha do CTG, em `/plataforma`, sem abrir nem trocar conta. Se o Asaas aprovou e o aviso não chegou, ela confere no painel e confirma, com motivo.

## O que fica guardado

- Identificador da conta, Wallet ID, e-mail e a situação de cada etapa. Endereço, telefone e arrecadação vão para o Asaas e não ficam aqui.
- A chave que o Asaas cria para a conta do CTG é descartada na resposta: a cobrança usa só a chave da plataforma. Nenhuma chave aparece em resposta, tela, registro ou banco.
- Conta e cobrança de teste não são apagadas. Conta pronta não muda de carteira, e a mesma carteira não serve a dois CTGs.
- Toda mudança fica em `auditoria_entidades`, com quem fez.

Quando a resposta do Asaas se perde, o pedido fica guardado. A nova tentativa procura no Asaas pelo CNPJ do CTG antes de criar outra conta.

## Configurar, só na nuvem

| Variável | Uso |
| :--- | :--- |
| `PAYMENT_PROVIDER` | `ASAAS` |
| `ASAAS_API_URL`, `ASAAS_API_KEY` | Endereço e chave da conta principal, que precisa ser de um CNPJ. |
| `ASAAS_WEBHOOK_TOKEN` | Senha dos avisos de pagamento. Dela sai uma senha diferente para os avisos de cada CTG. |
| `PUBLIC_API_URL` | Endereço público da API, com `https://`. É por ele que chegam os avisos da conta do CTG. |
| `ASAAS_ALERT_EMAIL` | Quem o Asaas avisa quando a entrega dos avisos falha. |

No painel do Asaas, na conta principal:

1. Crie o aviso de cobranças para `https://<api>/api/v1/financeiro/webhooks/asaas`, com o token de `ASAAS_WEBHOOK_TOKEN`, envio sequencial, todos os eventos de cobrança **e os de split** (`PAYMENT_SPLIT_*`). Sem os de split, a cobrança de teste nunca diz que o dinheiro chegou.
2. Confirme se o split está liberado. Conta nova pode vir com ele bloqueado, em **Integrações > Segurança**.
3. Para a conta que o CTG já tinha, peça ao Asaas para autorizar a carteira. Ele recusa o repasse para carteira que não faz parte do arranjo da conta principal, e a tela mostra **O Pix foi pago, mas a parte do CTG não chegou**.

O aviso da conta de cada CTG é criado sozinho na abertura. Depois de 15 falhas seguidas o Asaas para de mandar avisos: religue no painel dele.

## Rotas (prefixo `/api/v1`, só na nuvem)

| Rota | Quem | Regra |
| :--- | :--- | :--- |
| `POST /entidade/recebimento/abrir` e `/informar` | Patrão, com senha | Motivo quando já havia conta. `409` se a conta aberta aqui ainda vale, `424` quando o Asaas recusa ou não responde. |
| `POST /entidade/recebimento/teste` | Patrão | Conta aberta aqui só depois de aprovada. |
| `POST /plataforma/entidades/:id/recebimento/confirmar` | Administração | Com motivo. |
| `POST /financeiro/webhooks/asaas/contas/:contaId` | Asaas | Senha própria de cada conta. Repetição não muda nada. |

## Antes de vender de verdade

- **O Asaas real não foi exercitado.** Os testes usam um servidor local escrito a partir da documentação pública. Falta repetir o caminho com uma chave de testes dele e depois com um Pix real.
- A homologação de contas criadas por API, os limites e a taxa por conta são combinados com o Asaas. Ele também define como a marca dele deve aparecer. Hoje as telas trazem o texto com a razão social.

## Testes

`pnpm --filter @gestao-campeira/web test:e2e:recebimento` percorre tudo no navegador, da falta de CNPJ à troca de conta, passando por uma inscrição paga pelo portal. As regras estão em `apps/api/test/recebimento.test.ts`.
