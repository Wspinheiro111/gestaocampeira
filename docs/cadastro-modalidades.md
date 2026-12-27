# Cadastro de canchas e modalidades

Patrão e diretor campeiro cadastram canchas e modalidades na nuvem, enquanto o rodeio está em `RASCUNHO` ou `INSCRICOES_ABERTAS`. Quando a operação começa, o Hub recebe a cópia e passa a ser a única autoridade: a nuvem recusa qualquer mudança de cadastro com HTTP 409.

A tela é **Preparar o rodeio**, descrita em [Painel](painel.md), junto com o cadastro do rodeio, dos patrocinadores e da equipe.

## Rotas (prefixo `/api/v1`)

| Rota | Onde | Regra |
| :--- | :--- | :--- |
| `POST /rodeios/:id/canchas` | Nuvem | Código único no rodeio, inclusive entre canchas desativadas. |
| `POST /rodeios/:id/canchas/:canchaId/editar` | Nuvem | Informa o que foi lido em `esperada`; não desativa cancha padrão de uma modalidade. |
| `GET /rodeios/:id/canchas?todas=1` | Nuvem | Inclui as desativadas (patrão e diretor). Sem o parâmetro, só as ativas, como antes. |
| `GET /rodeios/:id/modalidades` | Nuvem e Hub | Regras, categorias, porteira, total de inscrições e de pré-filas ativas. |
| `GET /rodeios/:id/modalidades/modelos` | Nuvem | Modelos do regulamento. |
| `POST /rodeios/:id/modalidades` | Nuvem | Cria a partir de um modelo ou do zero. |
| `POST /rodeios/:id/modalidades/:modalidadeId/editar` | Nuvem | Substitui o cadastro inteiro; exige `versao_esperada`. |
| `POST /rodeios/:id/modalidades/:modalidadeId/excluir` | Nuvem | Só sem inscrições, pré-filas, voltas e prêmios. Exige motivo. |
| `POST /modalidades/:id/porteira` | Nuvem antes do início, Hub depois | Fecha ou reabre inscrições e recompras. Exige motivo. |

Toda mudança tem `client_mutation_id`, recibo na mesma transação e registro em `audit_logs` com o antes e o depois. Usamos `POST` com a ação no caminho porque o CORS da API não libera `PUT`, `PATCH` nem `DELETE`.

A porteira fechada no Hub gera o evento `PORTEIRA_MODALIDADE_ATUALIZADA`. **Atualize a nuvem antes do Hub**: uma nuvem antiga recusa o tipo novo e a fila de sincronização para até ser atualizada.

## O que muda depois da primeira inscrição

- Tipo da prova e tamanho da equipe ficam travados.
- Regras, recompra e valores podem mudar, com motivo. O valor já cobrado de quem se inscreveu não muda.
- Categoria com inscrições não sai, e idade, gênero e responsável só podem ficar mais abertos.
- Modalidade sem categorias não passa a exigir categoria.

## Uma modalidade por disputa

Ranking, forças e finais são apurados **por modalidade**. A categoria só decide quem pode entrar. Guri e veterano na mesma modalidade disputam o mesmo prêmio; para prêmios separados, cadastre modalidades separadas.

## Modelos

Os modelos seguem o Regulamento Campeiro do Estado do Rio Grande do Sul (MTG), atualizado em 11 e 12/04/2026, publicado em <https://www.mtg.org.br/regulamentos-do-mtg/>. Cada modelo traz os artigos, a medida da armada, as observações e a lista do que o organizador precisa confirmar.

O regulamento define provas, categorias e idades. **Não define** número de voltas, faixas das forças, descanso, desempate, valores nem premiação. Esses pontos chegam com os valores iniciais da SPEC, e dinheiro sempre chega zerado.

A idade é contada na data de início do rodeio (art. 2º, § 4º). As categorias já incluem quem o regulamento deixa subir ou descer.

### O que a organização confere fora do sistema

- Um competidor só pode escolher uma categoria individual por evento (art. 2º, § 1º e § 2º).
- Cargo de patrão ou capataz, e parentesco nas provas de família (art. 2º, § 9º).
- O mesmo cavalo não pode ser montado por dois laçadores da mesma equipe (art. 27).
- Recompra: o art. 82 só admite reinscrição se for adotada em encontro regional, e apenas para não classificados. O modelo de duelo vem com a recompra desligada.

### Divergência entre a SPEC e o regulamento

A SPEC pede no seed uma Vaca Parada até 12 anos. O regulamento de 2026 vai até 10 anos, em quatro categorias. O seed continua como a SPEC manda; os modelos seguem o regulamento.

## O que o cadastro recusa por ainda não existir

- Gineteada, rédeas, paleteada e provas de tempo.
- Vaca Parada em equipe.
- Desempate por redução de raia.

A recusa acontece no cadastro para o problema não aparecer no dia da prova.
