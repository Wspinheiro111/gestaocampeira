# Cockpit do narrador

A tela `/narrador/{canchaId}?rodeio={rodeioId}` atende à seção 9.4 da SPEC: brete, fila da mangueira e último lançamento com exportação de emergência, sem rolagem em tablet e notebook. Ela continua marcada como terminal em desenvolvimento e não está liberada para rodeio oficial.

## Regras da fila

- **Chamar:** só a primeira equipe aguardando, e apenas com a brete livre. O pedido leva a equipe que estava na tela; se a fila mudou, o Hub recusa com 409 em vez de chamar outra. Para chamar uma equipe de trás, é preciso pular as da frente.
- **Pular:** exige motivo, gera `INSCRICAO_PULADA_FILA` e registro em `audit_logs`. Não cria julgamento nem W.O. Uma equipe com armada ativa não pode ser pulada.
- **Rechamar:** exige motivo e gera `INSCRICAO_RECHAMADA_FILA`. A equipe volta à posição do sorteio, ou direto à brete se ninguém mais aguarda. A SPEC não descreve esse retorno: é uma extensão deste projeto.
- **Equipe que não volta:** a equipe pulada impede a homologação até a comissão decidir, caso a caso. Ou ela é rechamada e conclui, ou o juiz chefe ou o diretor de campo assina o W.O. com PIN e motivo de pelo menos dez letras. A SPEC não define esse destino; a regra foi decidida pelo responsável do projeto em 22/12/2026. Pular continua não sendo W.O., e nada acontece sozinho com o tempo.
- **O que o W.O. faz:** `POST /canchas/:id/declarar-wo` registra `WO` em todas as armadas da equipe naquela volta, encerra a equipe e grava `INSCRICAO_WO_PIN`, auditoria com PIN e recibo na mesma transação. A pontuação e a eliminação saem do motor da modalidade, como em qualquer volta zerada. A brete e o restante da fila não se movem.
- **Limites do W.O.:** só vale para equipe pulada e sem armada ativa. O jurado não consegue desfazê-lo. Assinado por engano, a comissão revisa cada armada com PIN; a equipe não volta para a brete, e por isso `REPETICAO` é recusada. Uma armada lançada offline para essa equipe que chegue depois do W.O. entra como conflito para a comissão decidir.
- **Quem rechama:** narrador, juiz, diretor de campo e juiz chefe. Chamar e pular continuam sem o juiz chefe, como na SPEC.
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
