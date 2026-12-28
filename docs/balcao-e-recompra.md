# Balcão da secretaria e recompra

Com o rodeio em `EM_ANDAMENTO`, só o Hub recebe inscrição presencial, porque só ele conhece a fila que está correndo na cancha. A nuvem recebe o evento depois e refaz a mesma conta. Aqui está a API; a tela que a usa está em [Tela da secretaria](secretaria.md).

## Rotas (prefixo `/api/v1`, papel `SECRETARIA`, só no Hub)

| Rota | O que faz |
| :--- | :--- |
| `POST /rodeios/:id/inscricoes/turbo` | Recebe o pagamento e inscreve. Aceita o código da pré-fila ou a equipe digitada (CPF e nome), nunca os dois. |
| `POST /rodeios/:id/inscricoes/:inscId/recompra` | Vende a segunda chance a uma equipe eliminada. |
| `POST /rodeios/:id/inscricoes/previa-balcao` | Mostra valor, posição na fila, equipes na frente e pendências de cadastro. Não grava nem reserva lugar. |
| `GET /rodeios/:id/balcao` | O que a tela precisa ao abrir: rodeio, operador, turno de caixa aberto, entidades e se há impressora. |
| `POST /rodeios/:id/inscricoes/busca` | Acha inscrições por código, CPF completo ou nome. Sem busca, as últimas do próprio operador. A resposta não traz CPF. |
| `POST /rodeios/:id/competidores/busca` | Procura por três letras do nome, sem diferenciar acento. Até 10 pessoas, só com o nome e o miolo do CPF, o bastante para separar homônimos. |
| `POST /rodeios/:id/competidores/cadastro` | Abre o cadastro de uma pessoa só: pelo CPF completo, ou pela escolha feita na lista. Duas pessoas com o mesmo nome e o mesmo miolo dão 409, e a secretaria pede o CPF. É `POST` para o CPF não ficar em endereço e histórico. |

Toda inscrição de balcão nasce paga, ligada ao caixa aberto do próprio operador, com código `SEC-0001` e comprovante térmico na resposta. Para o papel sair na impressora do Hub, ou em PDF, use as rotas de [Impressão](impressao.md). A mesma solicitação repetida devolve a mesma resposta e não cobra de novo. Uma recusa não deixa nada gravado pela metade.

O pedido pode levar `valor_previsto_centavos`, o valor que a tela mostrou. Se o preço mudou no Hub, a resposta é 409 e nada é cobrado.

## Quando a inscrição é aceita

| Situação da modalidade | Resultado |
| :--- | :--- |
| Nenhuma volta sorteada | Aceita, sem posição: entra no sorteio. |
| Volta 1 em andamento e modalidade com porteira aberta | Aceita e encaixada na fila. |
| Volta 1 em andamento e modalidade sem porteira aberta | Recusada. |
| Volta 1 encerrada ou homologada | Recusada. |
| Porteira fechada pela direção | Recusada. |

O encaixe não mexe em quem já laçou, em quem está na brete, em quem foi pulado e nos três próximos. A partir daí, usa a primeira posição que respeita o descanso da modalidade para cada laçador e cavalo compartilhado.

Se nenhuma posição respeita o descanso, a API recusa e a prévia avisa com `descanso_reduzido`. A secretaria pode reenviar com `aceitar_descanso_reduzido: true`; a equipe vai para o fim da fila e a decisão fica em `audit_logs` (`ENCAIXE_DESCANSO_REDUZIDO`).

`cavalos_compartilhados` liga dois laçadores ao mesmo cavalo pelo CPF. O segundo pode ser da mesma equipe ou já estar inscrito na modalidade. O vínculo vale só naquela modalidade, passa a contar no descanso da fila que está correndo e não troca um cavalo já declarado.

## Cadastro

- **CPF novo em prova adulta sem limite de idade:** CPF e nome bastam (`cadastro_simplificado_turbo = 1`).
- **Prova com faixa etária, ou competidor menor de 18:** nascimento e responsável legal são obrigatórios. Sem eles, HTTP 422. O responsável precisa ter CPF diferente do menor.
- **CPF já cadastrado:** o que faltava é completado. Se primeiro nome, nascimento, gênero ou responsável contradizem o cadastro, a API responde 409 com os campos de cada pessoa. A secretaria decide por integrante: `MANTER_CADASTRO` ou `USAR_INFORMADO`. A decisão vai para a auditoria só com o nome dos campos, sem os valores. A prévia aceita as mesmas decisões, para conferir idade e categoria antes de a equipe pagar.

O primeiro nome entra na conferência porque, no balcão, o erro mais provável é um dígito de CPF trocado, que inscreveria outra pessoa.

O Hub leva, no início da operação, os cadastros de quem já se inscreveu em qualquer rodeio da entidade. Cadastros de outras entidades não são copiados.

## Códigos e pagamentos vindos da internet

O código gerado pelo celular depois do início chega ao Hub no ciclo seguinte de sincronização. Sem internet no parque, ele não chega: a secretaria inscreve a equipe pelos dados. Pagamento online que cai depois do início aparece em `online-pendentes` e exige decisão, descrita em [Inscrição online e pagamentos](inscricao-e-pagamentos.md).

## Turno de caixa

| Rota (`/api/v1/financeiro/caixa`) | Quem | O que faz |
| :--- | :--- | :--- |
| `POST /abrir` | Secretaria, tesoureiro | Abre o turno do próprio operador. Só um aberto por pessoa. |
| `GET /:id` | Dono do turno ou tesoureiro | Totais por forma de pagamento, esperado e diferença. |
| `POST /:id/fechar` | Dono do turno ou tesoureiro | Registra o valor contado e encerra. Não reabre. |
| `GET /:id/comprovante` | Dono do turno ou tesoureiro | Comprovante térmico da SPEC 8.3. Só depois de fechado. |

O esperado é o saldo inicial mais o que entrou e saiu **em dinheiro**. Pix, cartão e crédito por chuva aparecem no comprovante, mas não mudam a gaveta. Quem paga prêmio em dinheiro sem ter saldo fecha com esperado negativo, e o comprovante mostra o valor assim. O envio à impressora está em [Impressão](impressao.md).

## Eliminação e recompra

Em `ELIMINACAO_DIRETA`, a equipe que não alcança o mínimo da volta fica eliminada assim que a última armada é registrada. Desfazer ou revisar a armada recalcula na hora, nos dois sentidos.

A recompra exige tudo isto:

1. A modalidade permite recompra, tem valor configurado e está com a porteira aberta.
2. A equipe inteira está fora: a inscrição original e as recompras anteriores.
3. A volta em que a equipe caiu ainda está em andamento e não passou da `volta_corte_recompra`.
4. A equipe ainda não usou o `max_recompras`, contado pela inscrição original.

A equipe, os cavalos e a entidade são copiados da inscrição original. A recompra é uma inscrição nova (`is_recompra = 1`), com lançamento `RECOMPRA`.

Se a eliminação for revertida **depois** de a recompra ser paga, as duas inscrições continuam na prova. O sistema não cancela nem devolve dinheiro sozinho: isso é decisão da comissão.

O Regulamento Campeiro do MTG-RS (art. 82) só admite reinscrição decidida em encontro regional. Os modelos de modalidade vêm com recompra desligada; ligar é escolha da direção do rodeio.

## Espelho na nuvem

Os eventos `INSCRICAO_PRESENCIAL_CRIADA`, `PRE_FILA_RESGATADA` e `RECOMPRA_CRIADA` levam a decisão do Hub, o resultado calculado e os cadastros conferidos. A nuvem aplica a mesma função e recusa o evento se código, valor ou posição não derem iguais.

A mesma pessoa pode ser cadastrada no Hub e na nuvem enquanto o Hub está sem internet. Nesse caso:

- a nuvem mantém um cadastro por CPF e guarda qual identificador o Hub usa (`competidores_vinculos_hub`);
- todo evento seguinte com aquele identificador é traduzido, da chamada à homologação;
- campos vazios são completados, e nada que a nuvem já sabia é apagado;
- se restar divergência, ou se a nuvem souber que a pessoa é menor e não tiver responsável, a inscrição é mantida e fica um aviso `CADASTRO_DIVERGENTE` na auditoria. Uma pessoa precisa resolver; ainda não há tela para isso.

## Atualização de versão

O formato do evento `PRE_FILA_RESGATADA` e a versão da prévia de homologação mudaram. Atualize com o Hub sem eventos pendentes, primeiro a nuvem e depois o Hub.

## O que foi testado

`apps/api/test/balcao.test.ts` roda nuvem e Hub reais, com bancos LibSQL em arquivo, e compara inscrições, integrantes, fila, pagamentos, pré-filas e auditoria dos dois lados. Cobre inscrição sem pré-fila, menor de idade, encaixe com porteira aberta, descanso reduzido, eliminação, recompra, conferência de cadastro, pessoa cadastrada nos dois lados e busca.

`apps/api/test/balcao-cavalo.test.ts` cobre o cavalo compartilhado e a busca de inscrições. A tela tem teste próprio, descrito em [Tela da secretaria](secretaria.md).

**Ainda não comprovado:** impressão em bobina física.
