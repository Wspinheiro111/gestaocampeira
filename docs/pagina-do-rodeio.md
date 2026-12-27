# Página do rodeio e pré-fila

Páginas públicas, na internet, atendidas pela nuvem. Entram no ar quando a organização abre as inscrições e seguem no mesmo endereço até depois do rodeio.

| Página | Endereço | Para quê |
| :--- | :--- | :--- |
| Rodeio | `/r/{endereço do rodeio}` | Inscrição com Pix ou cartão, placar, resultados e código de recompra. |
| Pré-fila | `/r/{endereço do rodeio}/pre-fila` | Preencher a inscrição na fila e receber um código para pagar no balcão. |

O cartaz de **Links e cartaz** tem um QR Code para cada uma.

## Inscrição pela internet

A pessoa escolhe a prova, digita a equipe, aceita o termo e paga. A equipe só está inscrita quando o provedor confirma o pagamento; antes disso a página diz "Falta pagar" e muda sozinha. As regras de cobrança estão em [Inscrição online e pagamentos](inscricao-e-pagamentos.md).

- **Cartão:** some da escolha perto do rodeio, com o motivo escrito. O Pix continua.
- **Menor de idade:** exige responsável legal com autorização, e a cobrança sai no nome de um adulto.
- **Dois laçadores no mesmo cavalo:** combinam uma palavra e digitam a mesma nas duas inscrições.
- **Depois do início:** a página abre no placar. Inscrição nova é só na secretaria.

## Pré-fila

É a página lida no cartaz, com o celular na fila e internet fraca. Por isso não usa a estrutura do aplicativo: é um HTML, um script (`apps/web/public/pre-fila.js`) e os dados do rodeio. O teste falha se os três passarem de 50 KB descompactados.

O código tem quatro letras ou números, vale 12 horas e aparece em letra gigante, preto no branco. Recarregar não perde o código, nem com o serviço fora do ar. Sem internet nenhuma a página não reabre: quem vai longe do sinal deve deixá-la aberta ou anotar o código.

O script repete regras que também vivem no serviço e no balcão (idade, responsável, CPF). O serviço confere tudo de novo, e `apps/web/test/pre-fila.test.ts` compara as duas versões. **Quem mudar uma regra precisa mudar nos dois lugares.**

## Placar

Mostra o que o Hub já enviou, com a hora do último envio. Se a internet do parque cair, os números daqui atrasam, e a página diz isso. Para número ao vivo no parque, use o [telão](telao-e-transmissao.md).

A recompra pública só gera o código. O pagamento é no balcão, onde a equipe entra na fila.

## Falhas

- **Resposta perdida depois de confirmar:** a página repete o mesmo pedido, com o mesmo identificador. Não cria outra inscrição, outra cobrança nem outro código.
- **Página aberta antes de uma mudança** (porteira fechada, cartão bloqueado): o serviço recusa, a página relê o rodeio e mantém o que foi digitado.
- **Nuvem fora do ar:** o placar aberto fica, com aviso de que pode ter mudado.

## Privacidade

- O aparelho guarda só o endereço e o código das inscrições feitas nele, nunca nome ou CPF.
- CPF vai no corpo do pedido, nunca no endereço.
- Na recompra, um CPF que não é da equipe recebe a mesma recusa de um código que não existe.
- A pré-fila só roda o próprio script e só conversa com a nuvem do rodeio.

## O que foi verificado

- `pnpm --filter @gestao-campeira/web test:e2e:portal`: dupla com Pix de demonstração, criança com responsável, resposta perdida, trava do cartão, placar durante a prova, queda da nuvem e recompra. No fim, procura dado pessoal em tudo o que chegou ao navegador (cenário 12).
- `pnpm --filter @gestao-campeira/web test:e2e:prefila`: peso da página, dupla, criança com responsável, resposta perdida, nuvem fora do ar, porteira fechada no meio e o código do celular lido no balcão com a equipe pronta.

**Ainda não comprovado:** cobrança real no Asaas, celular físico com rede ruim e leitura do cartaz impresso. Os textos do termo e da autorização do responsável são provisórios e precisam de revisão jurídica.

## Limites conhecidos

- A pré-fila não guarda o que está sendo digitado: se o celular fechar a página antes do código, a pessoa recomeça.
- A lista de CTGs só tem o que foi cadastrado no painel. Fora da demonstração ela começa vazia.
