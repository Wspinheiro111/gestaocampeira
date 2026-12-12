# Exportação de contingência

No Hub, `GET /api/v1/canchas/:canchaId/contingencia/export` exige sessão de `SECRETARIA`, `DIRETOR_CAMPEIRO` ou `NARRADOR` vinculada à entidade e ao rodeio da cancha. A resposta padrão é um ZIP com `contingencia.pdf` e `contingencia.csv`, produzidos a partir do mesmo retrato do banco. O cliente pode pedir somente um arquivo com `?formato=pdf` ou `?formato=csv`.

O PDF é A4, paginado e pronto para impressão. O CSV usa UTF-8 com BOM, ponto e vírgula e aspas; campos que poderiam ser interpretados como fórmulas por planilhas recebem um apóstrofo inicial. Ambos mostram a situação da volta e da fila, integrantes em ordem, ponteiro da brete, tentativas, decisões ativas, conflitos pendentes e o total de positivas ativas. O CSV também contém os horários UTC de cada decisão. Versões substituídas sem conflito pendente não entram na súmula; conflitos não são somados como decisões ativas. O arquivo não representa homologação esportiva.

A seleção de colunas é restrita ao necessário para identificar e operar a fila: CPF, telefone, nascimento e responsável não são incluídos. Nomes com opção de privacidade são mascarados. A fonte DejaVu Sans está incluída com sua licença para que o PDF não dependa de fontes instaladas no computador. Caso um caractere não esteja disponível na fonte, o PDF o sinaliza com `�`; o CSV preserva o texto, exceto caracteres de controle e direcionamento.

Sem volta ativa, os dois arquivos ainda são produzidos e identificam que não há volta na cancha. Se a estrutura esportiva for inconsistente, o Hub retorna `409` em vez de gerar uma súmula incompleta. Se o banco estiver ocupado após as tentativas internas, retorna `503` com `Retry-After`. O arquivo tem `Cache-Control: no-store` e deve ser tratado como documento operacional do rodeio.

Para medir o cenário da SPEC com 300 inscrições e 1.200 armadas, em equipamento sem outra carga relevante:

```bash
GESTAO_CAMPEIRA_BENCHMARK=1 pnpm --filter @gestao-campeira/api exec vitest run test/contingencia-carga.test.ts
```

O teste exige resposta em menos de um segundo, valida as 1.200 linhas de armadas do CSV e verifica o PDF A4 multipágina. Quando `pdftotext` está instalado, também confere as 300 inscrições e as 1.200 decisões no texto extraído. O workflow executa a medição isoladamente após o gate geral; o tempo depende do hardware e da carga do Hub.
