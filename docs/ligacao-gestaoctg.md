# Ligação com o GestãoCTG

O GestãoCTG é o sistema em que o CTG cuida do quadro social. Quem já está cadastrado lá não precisa ser digitado de novo aqui. A ligação só lê: nada é escrito no GestãoCTG.

## O que vem de lá

| O quê | Quando | Quem decide |
| :--- | :--- | :--- |
| Nome, CNPJ, cidade e patrões do CTG | Ao cadastrar um CTG, pela busca por CNPJ ou e-mail do patrão. Vem preenchido e ainda pode ser corrigido. | Administração |
| Nome, CPF, nascimento e gênero dos laçadores ativos | Depois que o patrão aperta **Trazer os laçadores** em `/painel/ctg`. | Patrão |

Um CTG que já estava aqui é ligado na ficha dele, em `/plataforma`, com motivo. Um CTG do GestãoCTG só pode estar ligado a um CTG daqui.

## Os laçadores

- São dados pessoais do quadro social. Por isso a administração pode ligar os dois sistemas, mas só o patrão traz as pessoas. A tela dele mostra quantas vieram e quantas ficaram de fora por não ter CPF válido, nunca os nomes.
- Ficam numa cópia separada (`lacadores_entidade`), refeita a cada busca. Não são cadastro de competidor: só passam a ser quando a secretaria inscreve a pessoa.
- A nuvem renova a cópia uma vez por dia. Se o GestãoCTG não responder, a cópia anterior continua valendo, a tela do patrão diz o que houve, e a nuvem tenta de novo em uma hora.
- A cópia vai com o rodeio para o computador do parque. No balcão, a busca por nome ou CPF mostra a pessoa como **quadro social do CTG** e já preenche o que se sabe dela. Quem já é competidor aparece só com o cadastro daqui.
- O gênero só vem quando o GestãoCTG sabe. Quando a prova exige e ele não veio, a secretaria pergunta.

**Parar de trazer** apaga a cópia da nuvem. Desligar os dois sistemas também. O computador do parque que já carregou um rodeio fica com a dele até o encerramento, quando ela é apagada, a menos que outro rodeio ainda esteja em andamento ali. Quem já foi inscrito continua, porque aquele registro é do rodeio.

## Configurar

Só na nuvem. As duas juntas ligam a consulta; com apenas uma, o serviço não sobe.

| Variável | Uso |
| :--- | :--- |
| `GESTAOCTG_URL` | Endereço publicado do GestãoCTG, com `https://` e sem nada depois do domínio. |
| `GESTAOCTG_SECRET` | Senha da consulta, a mesma dos dois lados, com 32 caracteres ou mais. |

Quem tem essa senha consulta qualquer CTG do GestãoCTG. Ela fica só no servidor e não aparece em resposta, tela nem registro. Sem as variáveis, a busca não aparece e o cadastro é digitado.

A consulta sempre usa `POST`, para CNPJ, e-mail e CPF não ficarem em endereço nem em registro de acesso.

## Rotas (prefixo `/api/v1`, só na nuvem)

| Rota | Quem | Regra |
| :--- | :--- | :--- |
| `POST /plataforma/gestaoctg/busca` | Administração | Por `cnpj` ou `email`. Não grava. `424` quando o outro lado falha. |
| `POST /plataforma/entidades` | Administração | Aceita `gestaoctg_id` e já nasce ligado. |
| `POST /plataforma/entidades/:id/gestaoctg/ligar` e `/desligar` | Administração | Com motivo. |
| `GET /entidade` | Patrão | O CTG dele e a situação da ligação. |
| `POST /entidade/lacadores/trazer` e `/parar` | Patrão | Pede a busca, que corre por fora; ou apaga a cópia, com motivo. |

Toda mudança tem recibo e fica em `auditoria_entidades`, com quem autorizou, quando e quantas pessoas, sem nome nem CPF.

## Testes

`pnpm --filter @gestao-campeira/web test:e2e:gestaoctg` percorre o caminho inteiro com nuvem, Hub e navegador: CTG trazido, convite, autorização do patrão, falha do outro lado, inscrição no balcão, parada e desligamento. O outro lado é um servidor local que segue o protocolo.

O mesmo roteiro roda contra um GestãoCTG de teste com `E2E_GESTAOCTG_URL` e `E2E_GESTAOCTG_SECRET`, depois de cadastrar nele os CTGs e laçadores inventados de `apps/web/test/e2e/gestaoctg-local.mjs`. Não aponte para o sistema publicado. Falta testar com ele publicado.
