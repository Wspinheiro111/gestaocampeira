# Telão e transmissão

Duas telas públicas por cancha, sem PIN, abertas pelos links do dia em **Preparar o rodeio > Links e cartaz**:

| Tela | Endereço | Para quê |
| :--- | :--- | :--- |
| Telão | `/telao/{rodeio}/{cancha}` | TV, projetor ou painel de LED no parque. |
| Transmissão | `/overlay/{rodeio}/{cancha}` | Faixa sobre o vídeo, no OBS ou programa parecido. |

As duas leem **só o Hub**. A nuvem pode estar atrasada sem saber, e número velho no telão é pior que tela parada. Fora do parque, o público usa a [página do rodeio](pagina-do-rodeio.md).

## O que aparece

- **Telão:** cancha, prova e volta; equipe na brete com as armadas de cada laçador; próximas equipes; classificação em páginas que trocam a cada 10 segundos; patrocinadores com o banner.
- **Transmissão:** cancha, prova, equipe na brete, armadas e placar parcial em uma faixa embaixo; patrocinadores em um canto.
- Cada armada publicada ganha um destaque de 4 segundos. Uma correção assinada mostra "Resultado revisado pela Comissão Julgadora" por 10 segundos.
- Campeã e "homologado" só aparecem depois da assinatura. Antes disso o telão traz o aviso de resultado parcial.

A armada só chega a essas telas depois da espera configurada no rodeio ("Espera antes de a armada ir ao ar"). Um toque errado desfeito dentro da espera nunca aparece.

## Montar no OBS

1. Adicione uma fonte **Navegador** com o link da cancha, largura 1920 e altura 1080. O fundo é transparente.
2. Se o programa não aceitar transparência, use `?chroma=green` no fim do endereço e aplique o filtro de recorte por cor.
3. Para posicionar a cena antes da prova, use `?ensaio=1`: mostra o fundo e um recado com o estado da conexão. **Tire o `ensaio` antes de ir ao ar.**

## Montar o telão

Abra o link em tela cheia (`F11`). A página se ajusta a 16:9, 4:3 e tela em pé. Ela pede ao navegador para não apagar a tela, mas isso só funciona em endereço HTTPS e em navegador que aceite. Desligue também a suspensão no aparelho.

## Patrocinadores

São cadastrados antes do rodeio, com onde aparecem: telão, transmissão e celular. Quem tem peso 3 aparece três vezes por ciclo, e a mesma empresa não se repete em seguida quando há outra para mostrar. O peso conta até 10. A vez sai do relógio, então as telas do parque mostram a mesma empresa se os relógios estiverem certos.

A imagem é reduzida no aparelho de quem cadastra e viaja dentro do cadastro, porque o Hub não tem internet no parque.

## Falhas

| Situação | Telão | Transmissão |
| :--- | :--- | :--- |
| Hub sem responder por 15 segundos | Números ficam, com o aviso "Sem conexão com o Hub desde..." | A faixa sai do ar. Patrocinadores continuam. |
| Página recarregada sem o Hub | "Sem conexão com o Hub". Nenhum número antigo. | Vazia. |
| Mesa corrigindo a volta | "Placar em conferência" | Vazia. |
| Rodeio ainda não recebido pelo Hub | "Cancha não encontrada" | Vazia. |

Nos quatro casos a tela tenta de novo sozinha e volta sem ninguém tocar nela. **Faixa vazia no ar não é defeito da cena:** confira o Hub e abra o mesmo link com `?ensaio=1` em outra janela para ler o motivo.

## Privacidade

As rotas `/api/v1/telao` e `/api/v1/overlay` montam a resposta campo a campo. CPF, nascimento, telefone, e-mail e responsável não estão no formato. Quem pediu proteção do nome aparece com o primeiro nome e as iniciais.

## O que foi verificado

`pnpm --filter @gestao-campeira/web test:e2e:midia` abre as duas telas em Chromium com o Hub e o banco reais. Confere o fundo transparente e o verde puro, o destaque da armada, o toque desfeito que nunca aparece (cenário 18), a revisão, a queda e a volta do Hub, a recarga sem Hub, a homologação e tudo o que chegou ao navegador, em busca de dado pessoal (cenário 12). O telão é medido em vários tamanhos para nenhum bloco ficar por cima de outro.

O teste também confere que as animações da faixa mexem só com posição, sem redesenhar a página a cada quadro.

**Ainda não comprovado:** 60 quadros por segundo no OBS, painel de LED ou TV real, um dia inteiro ligado, e o recorte por cor em uma transmissão de verdade.
