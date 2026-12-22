# Conexões locais do Hub

O cliente LibSQL local pode utilizar conexões físicas diferentes entre transações. Como `foreign_keys`, `synchronous`, `busy_timeout` e `recursive_triggers` são parâmetros por conexão, `openDatabase` configura e confere `ON`, `FULL`, `5000` e `ON` antes de usar cada conexão local; também verifica que o arquivo permanece em modo WAL. Essas configurações não são aplicadas ao cliente remoto.

Clientes abertos no mesmo processo para o mesmo arquivo compartilham uma fila, identificada pelo caminho real do arquivo. A fila mantém a operação ou transação local até seu encerramento e evita que um `BEGIN IMMEDIATE` bloqueie o event loop enquanto outra transação do próprio processo aguarda para concluir. Entre processos independentes, o bloqueio continua sendo feito pelo SQLite e o tempo de espera configurado é de cinco segundos. A fila não transfere a autoridade de escrita nem substitui o mecanismo de Hub único.

Dentro de uma transação, todas as consultas devem usar o objeto `tx` recebido no callback; uma operação iniciada por outro cliente para o mesmo arquivo aguarda o fim da transação. Transações e lotes abertos explicitamente em modo `read` recebem `query_only=ON`, pois a biblioteca local foi observada aceitando escrita apenas com o modo `read`. Após um lote de leitura, a próxima operação restaura e verifica o modo de escrita. Ao usar a API de transação diretamente, o chamador deve executar `commit`, `rollback` ou `close`, inclusive em caso de erro. Após uma reconexão, os parâmetros são novamente verificados antes de liberar o cliente.

Os testes abrem várias conexões e caminhos alternativos, verificam todos os parâmetros após transações sucessivas e exercitam gatilhos recursivos, erro no commit, rollback e escrita concorrente em outro processo. As migrations e os testes também conferem os gatilhos com `recursive_triggers` desligado explicitamente, para garantir que uma proteção não dependa apenas do parâmetro de conexão.

## Quando outro programa segura o banco

Um editor de SQLite com alteração pendente, uma migração ou outro processo pode manter a trava de escrita por mais de cinco segundos. Nesse caso o SQLite recusa a operação com `SQLITE_BUSY` e **deixa a instrução recusada em andamento na conexão**. Enquanto o coletor de lixo não a descarta, todo `COMMIT` seguinte falha com "SQL statements in progress", mesmo com o banco já livre. O defeito foi reproduzido em 22/12/2026: sem a correção, o Hub continuava recusando gravações depois que o outro programa terminava.

O cliente local agora marca a conexão que recebeu essa recusa e a troca por uma nova, com os parâmetros reaplicados e conferidos, antes da próxima operação. A troca acontece com a fila do arquivo na mão, então nenhuma transação aberta é cortada.

Na API, as gravações da operação repetem a transação inteira até seis vezes, consultando o recibo a cada uma. Se o banco continuar preso, a resposta é HTTP 503 com `Retry-After: 1`, nunca erro interno, e o aparelho pode repetir a mesma solicitação. Durante cada espera de cinco segundos o processo do Hub fica parado, porque a biblioteca local é síncrona. Por isso, **não abra o arquivo do Hub em outro programa com o rodeio em andamento**.

O teste de `packages/db/test/conexoes-locais.test.ts` prende o banco por seis segundos a partir de outro processo, nas duas formas de gravar. `apps/api/test/caixa-ocupado.test.ts` faz o mesmo com o Hub real ao abrir o caixa e ao sortear a ordem.

O cliente LibSQL usa um pool para reutilizar conexões concluídas. O projeto mantém um patch localizado na versão fixada da biblioteca para executar o commit e o rollback de limpeza pelo comando nativo, sem deixar uma instrução de controle pendente após um commit recusado. Testes no Linux verificam os descritores após 300 transações e dez falhas de commit; outros testes verificam que uma falha não deixa uma visão antiga dos dados e que as configurações são reaplicadas. O patch deve ser reavaliado a cada atualização do cliente.
