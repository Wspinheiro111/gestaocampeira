# Ligação com o GestãoCTG

O GestãoCTG é o sistema em que o CTG cuida do quadro social. Quem já está cadastrado lá não precisa ser digitado de novo aqui. A ligação só lê: nada é escrito no GestãoCTG.

## O que vem de lá

| O quê | Quando | Quem decide |
| :--- | :--- | :--- |
| Nome, CNPJ e cidade do CTG | Ao cadastrar um CTG, pela busca por CNPJ ou e-mail do patrão. Vem preenchido e ainda pode ser corrigido. | Administração |
| Patrões do CTG | Na mesma busca, se o patrão já autorizou no GestãoCTG. | Patrão, lá |
| Nome, CPF, nascimento e gênero dos laçadores ativos com 18 anos confirmados | Depois que o patrão autorizou no GestãoCTG e apertou **Trazer os laçadores** em `/painel/ctg`. | Patrão, nos dois lados |

**Só vem quem tem 18 anos confirmados.** Ficam de fora, sem nome nem CPF: o menor, o juvenil, quem está sem data de nascimento, com data inválida ou com uma data no cadastro de laçador e outra no de sócio. O Gestão Campeira faz a mesma conta ao receber, pelo dia de Brasília: quem não tem 18 anos completos, ou aparece com o mesmo CPF e datas diferentes, só entra na contagem. O GestãoCTG informa só quantos são (`omitidos_sem_maioridade`). Não é erro: a tela do patrão mostra o número como **para preencher à mão**, e a secretaria cadastra no balcão, com o responsável quando for menor. Corrigida a data lá, quem é maior vem na atualização seguinte.

Um CTG que já estava aqui é ligado na ficha dele, em `/plataforma`, com motivo. Um CTG do GestãoCTG só pode estar ligado a um CTG daqui.

## A autorização do patrão no GestãoCTG

O patrão entra no GestãoCTG, abre **Configurações**, **Segurança** e aperta **Autorizar o Gestão Campeira**. Vale para o CTG dele e pode ser retirada quando ele quiser.

| Situação lá | O que acontece aqui |
| :--- | :--- |
| Ainda não autorizou | A busca da administração acha o CTG, avisa que falta a autorização e não mostra patrão nenhum. Lista vazia não é lida como "CTG sem patrão": o nome e o e-mail são digitados. O pedido de laçadores fica como **Falta a autorização do patrão no GestãoCTG**, com o caminho para autorizar. |
| Autorizou depois do pedido | O patrão aperta **Já autorizei, buscar de novo**. O sistema não fica perguntando sozinho. |
| Retirou a autorização | A consulta seguinte é recusada. A nuvem apaga a cópia deste CTG na mesma transação, registra na auditoria e só volta a perguntar quando o patrão pedir. O computador do parque apaga a dele na próxima vez em que falar com a internet. |

A retirada é percebida na consulta seguinte, que é a renovação diária ou o botão **Atualizar agora**. O GestãoCTG não avisa a nuvem na hora.

## Os laçadores

- São dados pessoais do quadro social. Por isso a administração pode ligar os dois sistemas, mas só o patrão traz as pessoas. A tela dele mostra quantas vieram e quantas ficaram de fora por não ter CPF válido, nunca os nomes.
- Ficam numa cópia separada (`lacadores_entidade`), refeita a cada busca. Não são cadastro de competidor: só passam a ser quando a secretaria inscreve a pessoa.
- A nuvem renova a cópia uma vez por dia. Se o GestãoCTG não responder, a cópia anterior continua valendo, a tela do patrão diz o que houve, e a nuvem tenta de novo em uma hora.
- A cópia vai com o rodeio para o computador do parque. No balcão, a busca por nome ou CPF mostra a pessoa como **quadro social do CTG** e já preenche o que se sabe dela. Quem já é competidor aparece só com o cadastro daqui.
- O gênero só vem quando o GestãoCTG sabe. Quando a prova exige e ele não veio, a secretaria pergunta.

**Parar de trazer** apaga a cópia da nuvem. Desligar os dois sistemas também. O computador do parque apaga a dele assim que fala com a internet, porque cada leitura das entradas da nuvem diz se o quadro social ainda está liberado. Sem internet, a cópia sai no encerramento, a menos que outro rodeio ainda esteja em andamento ali. Quem já foi inscrito continua, porque aquele registro é do rodeio.

## Configurar

Só na nuvem. As duas juntas ligam a consulta; com apenas uma, o serviço não sobe.

| Variável | Uso |
| :--- | :--- |
| `GESTAOCTG_URL` | Endereço publicado do GestãoCTG, com `https://` e sem nada depois do domínio. |
| `GESTAOCTG_SECRET` | Senha da consulta, a mesma dos dois lados. Gere com `openssl rand -hex 32`. Com menos de 32 caracteres, ou repetida como "aaaa…", o serviço não sobe. |

Quem tem essa senha acha qualquer CTG do GestãoCTG, mas só lê patrão e laçador de CTG autorizado. Ela fica só no servidor e não aparece em resposta, tela nem registro. Sem as variáveis, a busca não aparece e o cadastro é digitado.

A consulta sempre usa `POST`, para CNPJ, e-mail e CPF não ficarem em endereço nem em registro de acesso.

### Trocar a senha sem parar

1. No GestãoCTG, a senha nova entra em `CAMPEIRA_INTEGRACAO_SECRET` e a antiga passa para `CAMPEIRA_INTEGRACAO_SECRET_ANTERIOR`. As duas valem.
2. Na nuvem do Gestão Campeira, `GESTAOCTG_SECRET` recebe a nova e o serviço é reiniciado.
3. No GestãoCTG, apague `CAMPEIRA_INTEGRACAO_SECRET_ANTERIOR`.

### Quando o GestãoCTG recusa

| Resposta | O que quer dizer | O que o sistema faz |
| :--- | :--- | :--- |
| 400 | Pedido fora do formato | Mantém a cópia, avisa na tela e tenta de novo em uma hora. |
| 401 | Senha errada, ou senha principal ainda não configurada lá. A anterior só vale junto com a principal | Mantém a cópia e fica um minuto sem chamar. Assim, insistir não gasta as 20 tentativas que o outro lado aceita em 15 minutos. |
| 403 | O CTG não autorizou | Apaga a cópia e espera o patrão. |
| 410 | CTG inexistente ou desativado lá | Mantém a cópia e avisa na tela. |
| 429 | Mais de 20 senhas erradas em 15 minutos pelo mesmo endereço | Mantém a cópia, diz na tela quantos minutos faltam e não chama até passar o tempo que o GestãoCTG pediu em `Retry-After` (15 minutos se ele não disser, no máximo uma hora). |

A lista vem em páginas. Uma página pode vir curta, ou vazia, e ainda ter a próxima: a leitura só termina quando o GestãoCTG diz que acabou, e só então a cópia é trocada.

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

`pnpm --filter @gestao-campeira/web test:e2e:gestaoctg` percorre o caminho inteiro com nuvem, Hub e navegador: CTG sem autorização, CTG trazido, convite, pedido do patrão antes e depois de autorizar lá, falha do outro lado, inscrição no balcão, autorização retirada no meio do rodeio, parada e desligamento. O outro lado é um servidor local que segue o protocolo.

O mesmo roteiro roda contra um GestãoCTG de teste com `E2E_GESTAOCTG_URL` e `E2E_GESTAOCTG_SECRET`, depois de cadastrar nele os CTGs e as pessoas inventadas de `apps/web/test/e2e/gestaoctg-local.mjs`. Quem autoriza e retira lá é o programa indicado em `E2E_GESTAOCTG_COMANDO`, chamado com `autorizar` ou `retirar` e o e-mail do patrão. Não aponte para o sistema publicado. Falta testar com ele publicado.
