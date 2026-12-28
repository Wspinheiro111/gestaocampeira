# Tela da secretaria

A tela `/secretaria?rodeio={rodeioId}` atende à seção 9.1 da SPEC. Ela conversa só com o Hub e usa as rotas de [Balcão e recompra](balcao-e-recompra.md). Continua marcada como terminal em desenvolvimento e não está liberada para rodeio oficial.

## Atendimento só pelo teclado

| Situação | Teclas |
| :--- | :--- |
| A pessoa tem o código da pré-fila | Código, `Enter`, forma de pagamento (`1` a `4`), `F2`. |
| A pessoa não tem código | `Enter` vazio, modalidade, CPF ou nome, `Enter`, forma de pagamento, `F2`. |
| Recomeçar | `Esc`. Com equipe digitada, a tela pede um segundo `Esc`. |

`F2` recebe e manda o comprovante para a impressora do Hub. O `Enter` leva ao próximo dado obrigatório que falta; os opcionais ficam no `Tab`. A forma de pagamento nunca vem marcada da equipe anterior. Quem digita rápido não precisa esperar o Hub abrir o cadastro da pessoa escolhida: as teclas ficam guardadas e vão para o campo seguinte.

Sem caixa aberto, a tela abre na aba **Caixa**, porque nada pode ser recebido antes disso.

## O que a tela decide e o que ela pergunta

- **Valor e posição** vêm sempre da prévia do Hub, refeita a cada cinco segundos. O pedido leva o valor mostrado; se o preço mudou, o Hub recusa em vez de cobrar outro.
- **Menor de idade ou categoria com responsável obrigatório:** abre o bloco do responsável legal, que precisa ser outra pessoa. O texto da autorização é provisório e depende de revisão jurídica (`TERMO_RESPONSAVEL`, em `packages/contracts`).
- **Data de nascimento:** digitada sempre em dia, mês e ano. O campo de data do navegador segue o idioma do computador e poderia trocar dia e mês.
- **Cadastro que contradiz o informado:** a tela mostra os dois lados e a pessoa da secretaria escolhe, olhando o documento. Mudar um dado depois desfaz a escolha.
- **Cavalo dividido:** vale para a modalidade escolhida, com alguém da equipe ou já inscrito.
- **Descanso reduzido e pagamento online tardio:** pedem confirmação de quem está no balcão.

## Falhas

- **Hub sem responder:** a equipe digitada continua na tela e o `F2` fica bloqueado com aviso. A secretaria não grava nada sem o Hub.
- **Resposta perdida depois do `F2`:** a tela avisa que não sabe se gravou, trava novos recebimentos e repete o mesmo pedido com o mesmo `client_mutation_id`. O Hub devolve o recibo original e não cobra de novo.
- **Sessão vencida:** o PIN é pedido por cima da tela. O pedido em dúvida segue com a sessão nova. Só o mesmo operador continua, porque o caixa aberto é dele.
- **Impressão:** cada via é um pedido próprio. `Enviado à impressora` significa que o Hub entregou os dados, não que o papel saiu.

## Privacidade

Sessão e dados das pessoas ficam só na memória: recarregar a página pede o PIN. O computador guarda apenas um identificador próprio. CPF vai no corpo do pedido, nunca no endereço, e a lista de nomes parecidos recebe do Hub só o nome e o miolo do CPF. O cadastro completo só vem da pessoa escolhida. A lista procura em todos os cadastrados naquele computador, e não só na entidade, porque o balcão precisa achar quem vem de fora.

## O que foi verificado

`pnpm --filter @gestao-campeira/web test:e2e:secretaria` usa Chromium, Hub, SQLite e uma impressora de rede simulada, que guarda os bytes recebidos. São doze inscrições sem mouse, cada uma conferida no banco e com uma única via enviada. Cobre pré-fila, busca por nome, cadastro novo, dupla com cavalo dividido, menor com responsável, cadastro divergente, crédito por chuva, resposta perdida, encaixe com a volta correndo, recompra, pagamento online incluído e devolvido, queda do Hub, sessão recusada e fechamento do caixa com falta. Também confere que nada rola para o lado em 1280, 1024 e 800 pixels.

O teste mede a meta de 20 segundos digitando quatro teclas por segundo. Isso cobre o tempo de tela, sem a conversa com a pessoa nem o manuseio do dinheiro.

**Ainda não comprovado:** o tempo real com um atendente, a saída do papel em bobina física e o uso no computador e na rede do parque.
