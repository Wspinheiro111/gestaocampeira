# Conta de recebimento do CTG

O dinheiro da inscrição paga pela internet vai direto para uma conta do CTG, no **Mercado Pago** ou no **Asaas**. Ele não passa pela conta da plataforma. Sem essa conta provada, o portal mostra **Inscrição só na secretaria do rodeio** e nada é cobrado.

A instalação liga um provedor ou os dois (`PAYMENT_PROVIDER`). Com os dois, cada CTG escolhe:

| | Mercado Pago | Asaas |
| :--- | :--- | :--- |
| Conta | A que o CTG já tem, autorizada na página dele | Aberta por aqui, ou uma que o CTG já tenha |
| Começa a vender | Depois do Pix de teste | Depois da aprovação do Asaas, ou do Pix de teste |
| Cartão parcelado | O laçador escolhe as vezes na página dele e paga os juros. O CTG recebe de uma vez | Parcelas iguais, sem juros do sistema. O dinheiro cai uma por mês |
| Diferença entre a taxa prevista e a real | Fica com o CTG | Fica com a plataforma |

## O caminho do patrão no Mercado Pago, em `/painel/ctg`

1. **Ligar a conta do Mercado Pago.** O patrão confirma a senha deste sistema, entra na página do Mercado Pago com a conta do CTG e autoriza. A senha de lá nunca passa por aqui.
2. **Entrar de novo na volta.** O pedido vale 30 minutos, uma vez, e só para o patrão que começou.
3. **Fazer a cobrança de teste.** Pix de R$ 5,00, com o e-mail de quem vai pagar, que não pode ser o da conta do CTG. Um centavo vai para a plataforma: é ele que prova a divisão. Sem a divisão, a conta não é liberada.

A autorização vale 180 dias e se renova sozinha a partir de 60 dias do fim. Se a renovação falhar, a tela avisa com 45 dias de antecedência. Se o CTG retirar a autorização, a venda para na hora e a tela pede para ligar de novo. A mesma conta, religada, volta a vender sem outro teste.

## O caminho do patrão no Asaas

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
- Do Mercado Pago: número da conta, e-mail e a autorização, fechada com `MERCADO_PAGO_TOKEN_SECRET`. Aviso de venda que não é daqui não é guardado.
- A chave que o Asaas cria para a conta do CTG é descartada na resposta: a cobrança usa só a chave da plataforma. Nenhuma chave aparece em resposta, tela, registro ou banco.
- Conta e cobrança de teste não são apagadas. Conta pronta não muda de carteira, e a mesma carteira não serve a dois CTGs.
- Toda mudança fica em `auditoria_entidades`, com quem fez.

Quando a resposta do Asaas se perde, o pedido fica guardado. A nova tentativa procura no Asaas pelo CNPJ do CTG antes de criar outra conta.

## Configurar, só na nuvem

| Variável | Uso |
| :--- | :--- |
| `PAYMENT_PROVIDER` | `ASAAS`, `MERCADO_PAGO` ou `ASAAS,MERCADO_PAGO` |
| `MERCADO_PAGO_CLIENT_ID`, `MERCADO_PAGO_CLIENT_SECRET` | Número e senha da aplicação criada no Mercado Pago. |
| `MERCADO_PAGO_WEBHOOK_SECRET` | Assinatura secreta dos avisos, mostrada na aplicação. |
| `MERCADO_PAGO_TOKEN_SECRET` | Fecha no banco a autorização de cada CTG. O comando `nuvem` cria. Se for trocada, todos precisam ligar a conta de novo. |
| `MERCADO_PAGO_TESTE` | `sim` com credenciais de teste. As telas avisam que a cobrança não tem valor. |
| `MERCADO_PAGO_PIX_FEE_*`, `MERCADO_PAGO_CARD_FEE_*` | Taxas usadas no preço. Sem elas valem as públicas para receber na hora: 0,99% no Pix e 4,98% no cartão. |
| `WEB_ORIGIN` | Endereço das telas, para onde o Mercado Pago devolve o patrão e quem pagou. |
| `ASAAS_API_URL`, `ASAAS_API_KEY` | Endereço e chave da conta principal, que precisa ser de um CNPJ. |
| `ASAAS_WEBHOOK_TOKEN` | Senha dos avisos de pagamento. Dela sai uma senha diferente para os avisos de cada CTG. |
| `PUBLIC_API_URL` | Endereço público da API, com `https://`. É por ele que chegam os avisos da conta do CTG. |
| `ASAAS_ALERT_EMAIL` | Quem o Asaas avisa quando a entrega dos avisos falha. |

Na aplicação do Mercado Pago, da conta da plataforma:

1. Cadastre o endereço de volta `https://<telas>/painel/ctg/mercado-pago` e ligue o PKCE.
2. Permita a renovação da autorização (`offline_access`). Sem ela, cada CTG teria de ligar a conta de novo a cada 180 dias.
3. Crie os avisos para `https://<api>/api/v1/financeiro/webhooks/mercado-pago`, com os eventos de pagamento e de vinculação de aplicações, e copie a assinatura secreta.

O aviso só diz que algo mudou: o valor e a situação são sempre lidos na conta do CTG. Sem aviso nenhum, a conferência periódica acha o pagamento.

No painel do Asaas, na conta principal:

1. Crie o aviso de cobranças para `https://<api>/api/v1/financeiro/webhooks/asaas`, com o token de `ASAAS_WEBHOOK_TOKEN`, envio sequencial, todos os eventos de cobrança **e os de split** (`PAYMENT_SPLIT_*`). Sem os de split, a cobrança de teste nunca diz que o dinheiro chegou.
2. Confirme se o split está liberado. Conta nova pode vir com ele bloqueado, em **Integrações > Segurança**.
3. Para a conta que o CTG já tinha, peça ao Asaas para autorizar a carteira. Ele recusa o repasse para carteira que não faz parte do arranjo da conta principal, e a tela mostra **O Pix foi pago, mas a parte do CTG não chegou**.

O aviso da conta de cada CTG é criado sozinho na abertura. Depois de 15 falhas seguidas o Asaas para de mandar avisos: religue no painel dele.

## Rotas (prefixo `/api/v1`, só na nuvem)

| Rota | Quem | Regra |
| :--- | :--- | :--- |
| `POST /entidade/recebimento/abrir` e `/informar` | Patrão, com senha | Motivo quando já havia conta. `409` se a conta aberta aqui ainda vale, `424` quando o Asaas recusa ou não responde. |
| `POST /entidade/recebimento/teste` | Patrão | Conta aberta aqui só depois de aprovada. No Mercado Pago, com `email` de quem paga. |
| `POST /entidade/recebimento/mercado-pago/ligar` | Patrão, com senha | Devolve o endereço da autorização. Motivo quando já havia conta. |
| `POST /entidade/recebimento/mercado-pago/concluir` | O mesmo patrão | Troca o código pela autorização. `409` se o pedido venceu, já foi usado ou a conta é de outro CTG. |
| `POST /plataforma/entidades/:id/recebimento/confirmar` | Administração | Com motivo. Só no Asaas: no Mercado Pago a prova é o teste. |
| `POST /financeiro/webhooks/asaas/contas/:contaId` | Asaas | Senha própria de cada conta. Repetição não muda nada. |

## Antes de vender de verdade

- **O Mercado Pago real não foi exercitado.** Os testes usam um servidor local escrito a partir da documentação pública. Com credenciais de teste, falta provar: a divisão no Pix direto (`application_fee`) e o menor valor aceito, se o líquido informado já desconta a parte da plataforma, se os avisos das contas autorizadas chegam ao endereço da aplicação e o que acontece quando quem paga usa o e-mail da conta que recebe.
- **O Asaas real não foi exercitado.** Os testes usam um servidor local escrito a partir da documentação pública. Falta repetir o caminho com uma chave de testes dele e depois com um Pix real.
- A homologação de contas criadas por API, os limites e a taxa por conta são combinados com o Asaas. Ele também define como a marca dele deve aparecer. Hoje as telas trazem o texto com a razão social.

## Testes

`pnpm --filter @gestao-campeira/web test:e2e:recebimento` percorre o Asaas no navegador, da falta de CNPJ à troca de conta, passando por uma inscrição paga pelo portal. `test:e2e:mercado-pago` faz o caminho do Mercado Pago com os dois provedores ligados: recusa, ligação, teste, inscrição por Pix e por cartão, autorização retirada e religada. As regras estão em `apps/api/test/recebimento.test.ts` e `mercado-pago.test.ts`.
