# Cockpit do narrador

A tela `/narrador/{canchaId}?rodeio={rodeioId}` atende à seção 9.4 da SPEC: brete, fila da mangueira e último lançamento com exportação de emergência, sem rolagem em tablet e notebook. Ela continua marcada como terminal em desenvolvimento e não está liberada para rodeio oficial.

## Regras da fila

- **Chamar:** só a primeira equipe aguardando, e apenas com a brete livre. O pedido leva a equipe que estava na tela; se a fila mudou, o Hub recusa com 409 em vez de chamar outra. Para chamar uma equipe de trás, é preciso pular as da frente.
- **Pular:** exige motivo, gera `INSCRICAO_PULADA_FILA` e registro em `audit_logs`. Não cria julgamento nem W.O. Uma equipe com armada ativa não pode ser pulada.
- **Rechamar:** exige motivo e gera `INSCRICAO_RECHAMADA_FILA`. A equipe volta à posição do sorteio, ou direto à brete se ninguém mais aguarda. A SPEC não descreve esse retorno: é uma extensão deste projeto.
- **Pendência:** equipe pulada impede a homologação e a próxima volta até ser rechamada e concluir. A SPEC não define o destino de quem nunca volta; essa é uma decisão esportiva em aberto, e o sistema não a presume.
- **Descanso curto:** aparece como alerta e não bloqueia a chamada.

Podem chamar, pular e rechamar: narrador, juiz da cancha e diretor campeiro. O Hub confere papel, entidade, rodeio e cancha em cada pedido.

## Falhas

- O tempo real serve só de sinal: cada aviso faz a tela consultar `estado-narrador` de novo. Sem avisos, a consulta ocorre a cada quatro segundos.
- Sem confirmação do Hub, o último retrato continua visível com horário, borda tracejada e o rótulo **SEM CONFIRMAÇÃO**. Chamar, pular e rechamar ficam bloqueados. Um retrato com mais de dez segundos também não autoriza nenhuma ação, inclusive quando o aparelho volta da tela apagada.
- Se a resposta de um pedido se perde, a tela diz que não sabe o resultado. **Confirmar novamente** repete o mesmo `client_mutation_id`, e o Hub devolve o recibo original sem aplicar duas vezes. Nada é reenviado sem toque humano.
- Se o cursor do Hub recuar, como após restaurar um backup, a tela pede conferência com o jurado.

## Exportação

PDF e CSV são gerados pelo Hub a partir do banco atual. A exportação é uma leitura e hoje não gera registro em `audit_logs`. Com o Hub fora do ar, **Cópia do último retrato** gera um CSV no aparelho; o nome do arquivo e cada linha declaram que o conteúdo não foi confirmado.

## Privacidade

A sessão fica apenas na memória da aba: recarregar exige o PIN. O aparelho guarda somente um identificador próprio, sem dado pessoal. As respostas não contêm CPF, telefone nem data de nascimento.

## Implantação

Atualize a nuvem antes do Hub. Uma nuvem antiga recusa com 422 os eventos de rechamada e interrompe a sincronização até ser atualizada; os eventos permanecem no Hub.

## O que foi verificado

`pnpm --filter @gestao-campeira/web test:e2e:narrador` usa Chromium, Hub e SQLite reais, com banco temporário, e cobre: PIN de outro papel, sorteio e armadas vindos de outros aparelhos, toque duplo, resposta perdida, fila alterada com o diálogo aberto, rechamada, downloads, queda abrupta e volta do Hub, ausência de CPF e ausência de rolagem em 1024×768, 768×1024, 1280×800 e 1366×768. Somente a conferência de desenho com equipe de quatro e nomes longos altera a resposta do Hub no navegador.

Continuam pendentes de validação física: leitura sob sol forte, uso com luva, som ambiente da cancha, rede Wi-Fi do local e operação simultânea com o jurado em aparelhos reais.
