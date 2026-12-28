# Painel

O CTG e o patrão chegam pela [administração do sistema](cadastro-de-ctg.md). Daí em diante, o endereço `/painel` leva a quatro portas:

| Porta | Serviço | Entrada | Quem |
| :--- | :--- | :--- | :--- |
| **Preparar o rodeio** (`/painel/cadastro`) | Nuvem | E-mail e senha | Patrão, diretor campeiro, tesoureiro |
| **Pré-voo no parque** (`/painel/pre-voo`) | Nuvem e Hub | E-mail e senha | Descrito em [Pré-voo](preflight-preparacao.md) |
| **Conduzir o rodeio** (`/painel/rodeio`) | Hub | PIN | Patrão, diretor campeiro, juiz chefe, tesoureiro |
| **Meu CTG** (`/painel/ctg`) | Nuvem | E-mail e senha | Patrão. O que vale para todos os rodeios, como [trazer os laçadores do GestãoCTG](ligacao-gestaoctg.md) |

A tela só oferece o que a função da pessoa pode fazer. O serviço confere de novo em cada pedido.

## Preparar o rodeio

| Área | O que faz | Quem muda |
| :--- | :--- | :--- |
| Preparação | O que está pronto, o que falta e o botão que abre as inscrições. | Patrão, diretor |
| Dados | Nome, endereço na internet, lugar, datas, cartão, telão e transmissão. | Patrão, diretor |
| Canchas, Provas | [Cadastro de canchas e modalidades](cadastro-modalidades.md). | Patrão, diretor |
| Patrocinadores | Logo, banner, cota, peso e onde aparece. | Patrão, diretor |
| Equipe | Pessoas, funções, PIN, senha e [link para a pessoa criar a própria senha](cadastro-de-ctg.md#o-link-de-acesso). | Patrão |
| Links e cartaz | Cartaz A4 com QR Code e um endereço para cada aparelho do parque. | Patrão, diretor |
| CTGs | Inclui a entidade que falta na lista. | Patrão, diretor |
| Computador do parque | Dá o comando que carrega o rodeio no computador do parque, depois de iniciada a operação. Mostra quem comanda o rodeio e até onde a nuvem recebeu. Passa o rodeio para outro computador quando o do parque se perde. Ver [Troca do computador](troca-do-computador.md). | Patrão, diretor |
| Fechamento | [Fechamento financeiro](fechamento-financeiro.md). O endereço da contabilidade é só do patrão. | Patrão, tesoureiro |
| Auditoria | Quem mudou o quê, quando e por quê. | Patrão, diretor |

**Abrir as inscrições** exige uma cancha, uma prova com a porteira aberta e data que não passou. Depois disso o endereço público não muda, e trocar data, lugar ou cartão pede motivo. Mudar a data de início também confere a idade de quem já se inscreveu, e a recusa diz quais inscrições ficariam fora da regra.

**PIN e senha.** O PIN é sorteado, mostrado uma vez e único na entidade. Trocar ou retirar o PIN encerra o que estava aberto com o antigo. Nem ele nem a senha aparecem de novo, nem na auditoria. A equipe é da entidade: vale para todos os rodeios dela.

Na nuvem, o PIN só abre o teste do tablet, que é do jurado e do juiz chefe. As outras funções entram com e-mail e senha: seis dígitos podem ser adivinhados por quem tenta de vários endereços, e o PIN de um patrão abriria a equipe e a conta de recebimento. No parque, com o Hub na rede local, o PIN continua valendo para todas as funções. Quem erra a função recebe a mesma resposta de quem erra o PIN. Muitos PINs errados fazem a pessoa ou o aparelho esperar alguns minutos, sem travar quem já entrou. Por isso cada aparelho, inclusive o reserva, deve [entrar uma vez antes da prova](instalacao-do-parque.md#preparar-os-aparelhos).

Com o rodeio em andamento, o cadastro fica só para leitura e aponta para o painel do Hub. **Computador do parque** é a exceção: é nessa hora que ele serve. A equipe também continua editável. Com o parque na internet, tirar ou devolver um acesso e trocar um PIN chegam ao Hub em instantes. Pessoa nova e mudança de função só valem no próximo rodeio. O que a pessoa lança no parque até lá é conferido pela função que ela tinha quando o rodeio foi carregado.

### Rotas da nuvem (prefixo `/api/v1`)

| Rota | Regra |
| :--- | :--- |
| `GET /rodeios`, `POST /rodeios` | Lista e cria. O rodeio nasce em `RASCUNHO`, com o modelo de cobrança e o piso do contrato da entidade. |
| `GET` e `POST /rodeios/:id/configuracao` | Dados do rodeio. A gravação exige `versao_esperada`. |
| `POST /rodeios/:id/abrir-inscricoes` | Passa para `INSCRICOES_ABERTAS`. |
| `POST /rodeios/:id/patrocinadores` e `/:patrocinadorId/editar` | Patrocinador sai do ar desativado, nunca apagado. |
| `GET` e `POST /rodeios/:id/equipe`, `/:usuarioId/editar`, `/pin`, `/senha` | Só o patrão grava. Ninguém muda a própria função. |
| `POST /rodeios/:id/entidades` | Inclui um CTG. |
| `POST /rodeios/:id/erp` | Endereço da contabilidade. Só o patrão. |
| `GET /rodeios/:id/hub`, `POST /rodeios/:id/trocar-hub` | Computador do parque e a troca dele. A gravação exige motivo e o último registro que a pessoa viu. |

Toda gravação tem `client_mutation_id`, recibo na mesma transação e registro em `audit_logs`.

## Conduzir o rodeio

A área **Provas** mostra, para cada prova, o próximo passo: sortear, acompanhar, conferir ou premiar. As outras são **Jurados**, **Prêmios**, **Fechamento**, **Auditoria** e **Encerrar**.

| Ato | Quem | O que pede |
| :--- | :--- | :--- |
| Sortear a ordem de chamada | Diretor campeiro | Confirmação |
| Fechar ou reabrir a porteira | Patrão, diretor | Motivo |
| Chamar de novo a equipe pulada | Diretor, juiz chefe | Motivo |
| Encerrar o rodeio | Patrão, diretor | Motivo |
| Assinar W.O., resolver divergência, revisar armada | Diretor, juiz chefe | PIN e motivo |
| Homologar a volta, assinar a premiação | Diretor, juiz chefe | PIN e motivo |
| Acordo de racha | Patrão, diretor | PIN e motivo |
| Cancelar por chuva | Patrão, tesoureiro | PIN e motivo |
| Tirar ou devolver o acesso de um jurado | Patrão, diretor, juiz chefe | PIN e motivo |

Todos ficam na auditoria, com o nome de quem decidiu. O PIN é sempre o da pessoa que entrou.

- **Tirar o acesso de um jurado vale na hora**, em qualquer aparelho do parque e sem internet. As armadas que o Hub já recebeu continuam valendo. As que ficaram guardadas no tablet só entram se o acesso for devolvido, e até lá a cancha segue por outro aparelho. A decisão sobe para a nuvem e vale até alguém devolver.
- **O parque só devolve o acesso que ele tirou.** O que o patrão tirou pela internet, só o patrão devolve. O acesso das outras funções muda apenas pela internet.
- **Equipe pulada não vira W.O. sozinha.** Enquanto houver uma, a volta não fecha: a comissão chama de novo ou assina o W.O.
- **Nenhum campeão é declarado pela tela.** Quando a regra não resolve (sobrou uma equipe, ninguém passou), a comissão escolhe antes de assinar. Ver [Finais e premiação](finais-e-premiacao.md).
- O prêmio assinado é pago no caixa da secretaria, na aba **Prêmios** de lá.

## Falhas

- **Sem resposta do serviço:** o que está na tela fica marcado como antigo e nada pode ser assinado ou gravado.
- **Resposta perdida depois de confirmar:** a tela avisa que não sabe se gravou e repete o mesmo pedido, com o mesmo identificador.
- **Outra pessoa gravou antes:** o serviço recusa em vez de sobrescrever, e a tela mostra a versão nova sem perder o que foi digitado.
- **Mudança não salva:** sair pela tela ou pelo botão voltar pede confirmação.
- **Sessão vencida:** a entrada é pedida por cima da tela. Só a mesma pessoa continua de onde parou.

## O que foi verificado

- `pnpm --filter @gestao-campeira/web test:e2e:cadastro`: do rodeio em branco à página pública no ar, com nuvem, Hub e web reais. Cobre recusas, repetição sem duplicar, edição simultânea, PIN, senha, cartaz em uma folha, chave da contabilidade que não volta para a tela, permissões de cada função, celular, só leitura e sessão vencida.
- `pnpm --filter @gestao-campeira/web test:e2e:painel`: do sorteio ao encerramento. Cobre W.O., divergência, revisão, finais, racha, premiação, pagamento, acesso de jurado tirado e devolvido, queda do Hub e prévia de chuva.

**Ainda não comprovado:** uso por uma comissão de verdade, leitura do cartaz impresso, contabilidade real recebendo o fechamento.

## Limites conhecidos

- Os CTGs são incluídos um por vez e só até o início do rodeio. Não há importação da lista do MTG.
- Patrocinadores não mudam no Hub durante o rodeio. Da equipe, o Hub só tira e devolve o acesso de jurado.
- O acesso tirado pela internet vale no Hub assim que ele sincroniza, e o aparelho sai da tela na consulta seguinte.
- Premiação assinada errada não tem correção pela tela.
- W.O. assinado por engano só se corrige revisando armada por armada.
