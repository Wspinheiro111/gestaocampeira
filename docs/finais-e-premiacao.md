# Finais e premiação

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

## Evidência automatizada

- `apps/api/test/racha.test.ts`: nuvem e Hub reais. PIN ausente, curto, errado e de outro perfil (403); divisão exata; repetição e envio simultâneo; rodada pendente, sorteada, no meio e completa; mata-mata; campeão definido; regra que proíbe; evento adulterado; igualdade entre os dois bancos.
- `validation/sqlite_check.py`: proteções do banco para acordo e premiação.
