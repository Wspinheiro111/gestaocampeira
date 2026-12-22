# Finais e premiação

## Como a disputa chega ao campeão

| Formato | Caminho |
|---|---|
| Acumulativo com forças | Voltas classificatórias, final de cada força e, no empate, mata-mata da própria força. |
| Eliminação direta (duelo) | Voltas classificatórias com corte, depois rodadas de mata-mata sem força, até restar uma equipe. |

Nos dois casos a homologação continua sendo o ato que fecha a volta, com PIN do diretor campeiro ou do juiz chefe e a versão da prévia conferida. Nenhum campeão é declarado sozinho pelo sistema.

**Decisões que só a comissão toma.** A SPEC não diz o que fazer quando sobra uma equipe só ou quando ninguém atinge o corte. O sistema não escolhe: a prévia devolve `desfecho_sugerido` com as opções possíveis, e a homologação é recusada (409) até o corpo trazer `decisao_comissao`.

| Situação | Opções aceitas em `decisao_comissao` |
|---|---|
| Restou uma equipe e ainda há volta classificatória | `DECLARAR_CAMPEA` ou `SEGUIR_DISPUTA` |
| Restou uma equipe na última volta de eliminação, ou a força tem uma equipe só (mesmo sem laçar) | `DECLARAR_CAMPEA` |
| Nenhuma equipe atingiu o corte da volta | `MANTER_TODAS`: voltam todas as que estavam na volta |

- Uma opção que não corresponde ao resultado é recusada, inclusive quando a volta segue normalmente.
- Em `MANTER_TODAS`, quem caiu em volta anterior continua fora, e a equipe que já pagou recompra volta só pela inscrição nova.
- Declarar campeã a equipe única de uma força não interrompe outra volta em andamento na cancha.
- A escolha fica na auditoria e no evento enviado à nuvem, que refaz a conta e recusa decisão ausente ou diferente.
- No mata-mata, quando todas erram, a rodada se repete sem precisar de decisão, como manda a SPEC 6.1.6.

## Acordo de racha

O acordo de racha encerra uma força (ou uma rodada de mata-mata) quando os finalistas combinam dividir o prêmio. Só existe no Hub, durante o rodeio, e a nuvem repete a mesma regra ao receber o evento.

| Rota | Quem | Efeito |
|---|---|---|
| `GET /canchas/:canchaId/voltas/:voltaId/acordo-racha?valor_pote_centavos=` | Diretor campeiro, patrão | Prévia: finalistas, aviso obrigatório da SPEC 9.6, divisão do valor informado e a versão que precisa ser devolvida na assinatura. Não grava nada. |
| `POST` no mesmo caminho | Diretor campeiro, patrão, com PIN | Encerra a volta, grava a assinatura, a auditoria e uma premiação por finalista. |

**Quando o acordo é aceito**

- A modalidade permite acordo (`permite_acordo_racha`) e a volta é `FORCA_FINAL` ou `MATA_MATA` ainda não homologada.
- Antes da primeira armada da rodada: dividem todos os finalistas da última decisão assinada por PIN.
- Com a rodada completa e sem conflito: dividem só os que continuariam na disputa; os demais ficam eliminados, como na homologação comum.

**Quando é recusado**

- No meio da rodada. Parte das equipes já laçou e parte não, e a SPEC não diz quem seria finalista nesse ponto. O sistema pede para concluir a rodada; ele não escolhe.
- Quando a rodada já definiu um campeão: o caminho é homologar o resultado.
- Quando a inscrição foi alterada por fora da decisão assinada, quando a prévia mudou desde a conferência ou quando o valor não alcança um centavo por finalista.

**Valor do pote.** Quem assina digita o valor. A prévia mostra a soma dos valores fixos cadastrados para as colocações em disputa apenas como lembrete; ela nunca é usada sozinha. A divisão é inteira em centavos, a soma é sempre igual ao pote e a sobra vai para o primeiro finalista da lista assinada. Exemplo do cenário 19: R$ 1.000,00 entre três dá R$ 333,34, R$ 333,33 e R$ 333,33.

**O que fica gravado.** A volta passa a `HOMOLOGADA` com `encerrado_por_acordo_racha = 1`, e cada finalista recebe uma premiação em primeiro lugar com código de recibo único. O banco recusa a volta de racha sem evidência de PIN própria e sem pelo menos duas premiações, e recusa alterar ou apagar uma premiação assinada. Só o pagamento pode ser registrado depois, uma vez.

O aviso em tempo real da cancha diz que a final terminou por acordo, sem valores nem nomes, porque a mesma sala atende telas do público.

## Prêmios por colocação

A SPEC lista a tabela de prêmios e o recibo, mas não define rota nem momento para os prêmios que não vêm de racha. As rotas abaixo são uma extensão nossa, separada da homologação do campeão: homologar o resultado não cria prêmio nenhum.

| Rota | Quem | Onde | Efeito |
|---|---|---|---|
| `GET /canchas/:canchaId/voltas/:voltaId/premiacao` | Diretor campeiro, juiz chefe | Hub | Campeão homologado, equipes que podem ser premiadas, prêmios já assinados e o lembrete do cadastro. |
| `POST` no mesmo caminho | Diretor campeiro, juiz chefe, com PIN | Hub | Assina colocação e valor de cada equipe, com auditoria `HOMOLOGAR_PREMIACAO`. |
| `GET /rodeios/:id/premiacoes` | Patrão, tesoureiro, diretor, juiz chefe, secretaria | Hub e nuvem | Lista os prêmios e o que já foi pago. |
| `GET /rodeios/:id/premiacoes/:premiacaoId/recibo` | Os mesmos | Hub e nuvem | Recibo térmico da SPEC 8.2, na bobina configurada. O envio à impressora do Hub está em [Impressão](impressao.md). |
| `POST /rodeios/:id/premiacoes/:premiacaoId/pagar` | Secretaria, tesoureiro, com turno aberto | Hub | Registra a saída no caixa (`PREMIO_PAGO`), em dinheiro ou Pix. |

**Quem ocupa cada lugar.** O primeiro lugar é sempre da equipe que a comissão homologou como campeã; o sistema recusa outra. Do segundo em diante, a comissão digita. A SPEC não diz como ordenar quem caiu na mesma rodada, então o sistema não sugere ordem e aceita duas equipes na mesma colocação. Depois de um racha, só da segunda colocação em diante, para quem não entrou no acordo.

**Valores.** O cadastro da modalidade aparece como lembrete. No prêmio por percentual, a base é o valor líquido das inscrições pagas da modalidade naquele momento, e as sobras de centavos ficam com o primeiro lugar. Com mais de uma força, o cadastro não diz como dividir o pote entre elas; a resposta informa a quantidade de forças para a tela alertar. Valor zero serve para quem recebe só troféu.

**Assinado não muda.** Uma equipe tem no máximo um prêmio, e o banco recusa alterar valor, colocação ou assinante. A comissão pode completar depois as colocações que faltaram. Um valor assinado errado ainda não tem correção no sistema: a rotina de retificação precisa ser definida com a entidade.

**Pagamento.** O caixa paga exatamente o valor assinado, uma única vez, e a saída entra no turno de quem pagou. O sistema não move dinheiro: o Pix ou a entrega em espécie é feita pela secretaria. O recibo leva o código da inscrição, sem CPF nem nomes dos competidores.

## Evidência automatizada

- `apps/api/test/premiacao.test.ts`: nuvem e Hub reais. PIN ausente, curto, errado e de outro perfil; disputa sem campeão; colocação incompatível com o campeão; equipe de fora; assinatura e pagamento simultâneos; repetição; troféu sem valor; turno de caixa ausente; percentual do arrecadado; empate de colocação; prêmio depois do racha; eventos adulterados; igualdade entre os dois bancos.
- `apps/api/test/finais.test.ts`: nuvem e Hub reais. Duelo da primeira volta ao campeão; ninguém passa; equipe única no duelo e na força, com outra força em andamento; recompra; decisão ausente, trocada ou inválida; evento adulterado; igualdade entre os dois bancos.
- `apps/api/test/racha.test.ts`: nuvem e Hub reais. PIN ausente, curto, errado e de outro perfil (403); divisão exata; repetição e envio simultâneo; rodada pendente, sorteada, no meio e completa; mata-mata; campeão definido; regra que proíbe; evento adulterado; igualdade entre os dois bancos.
- `validation/sqlite_check.py`: proteções do banco para acordo e premiação.
