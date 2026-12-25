-- O GestaoCTG passou a deixar de fora tambem quem nao tem data de nascimento confiavel, nao so o menor. O SQLite reescreve os gatilhos que usam a coluna.
ALTER TABLE `ligacoes_gestaoctg` RENAME COLUMN `lacadores_menores` TO `lacadores_sem_maioridade`;
