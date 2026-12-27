# Impressão de comprovantes

Quem fala com a impressora térmica é o Hub, não o navegador (SPEC, ADR-03). A tela pede o papel, o Hub monta o texto a partir do banco e envia por rede (porta 9100) ou pela fila do sistema operacional. Sem impressora, o mesmo documento sai em PDF A4.

A SPEC descreve a ponte e os papéis, mas não lista a rota. As duas abaixo são uma extensão nossa.

## Rotas (prefixo `/api/v1`, só no Hub)

| Rota | O que faz |
| :--- | :--- |
| `POST /rodeios/:id/impressoes` | Manda um documento à impressora. Corpo: `client_mutation_id`, `device_id`, `tipo` e `registro_id`. |
| `GET /rodeios/:id/impressoes/pdf?tipo=&registro_id=` | O mesmo documento em A4, para baixar. |

| `tipo` | `registro_id` | Quem pode | Quando sai |
| :--- | :--- | :--- | :--- |
| `INSCRICAO` | Inscrição de balcão, recompra ou online | Secretaria, tesoureiro | Só com a inscrição paga. |
| `PREMIACAO` | Prêmio assinado por PIN | Patrão, tesoureiro, diretor, juiz chefe, secretaria | Depois da assinatura. |
| `TURNO_CAIXA` | Turno de caixa | Dono do turno ou tesoureiro | Só depois de fechado. |

Cada via é lida do banco na hora. A segunda via da inscrição mostra a posição atual na fila e só anuncia sobra de crédito que ainda não foi gasta. Nenhum papel leva CPF, telefone ou data de nascimento.

## O que a resposta quer dizer

| `estado` | Significado | O que a pessoa faz |
| :--- | :--- | :--- |
| `ENVIADO` | A impressora aceitou os dados. **Não prova que o papel saiu.** | Confere a bobina. |
| `PREVIA` | Não há impressora configurada no Hub. Nada foi impresso. | Baixa o PDF. |
| `INCERTO` | O envio falhou ou o Hub caiu no meio. O papel pode ter saído. | Confere a bobina antes de pedir outra via. |
| `EM_ENVIO` | Outro pedido igual ainda está a caminho. | Espera e consulta de novo. |

**Um pedido, no máximo um papel.** Repetir o mesmo `client_mutation_id` devolve o resultado guardado e não imprime de novo, mesmo que o primeiro envio tenha falhado. A segunda via é um pedido novo, com outro identificador. Quando o Hub reinicia, o que estava em `EM_ENVIO` vira `INCERTO`; nada é reenviado sozinho.

Dois pedidos ao mesmo tempo entram em fila: a impressora recebe um papel por vez.

O registro fica na tabela `impressoes` do Hub, sem exclusão nem edição depois de concluído. Ele não vai para a nuvem, porque descreve um equipamento do parque e não muda o rodeio.

## Configuração

`PRINTER_MODE` (`PREVIEW_ONLY`, `TCP` ou `SPOOLER`), `PRINTER_TCP_HOST`, `PRINTER_TCP_PORT`, `PRINTER_SPOOLER_QUEUE`, `PRINTER_WIDTH_MM` (58 ou 80) e `PRINTER_CODEPAGE` (`cp850` ou `cp860`). O comprovante de inscrição também precisa de `PUBLIC_PORTAL_URL`, usado no QR Code. Sem ele, o teste da impressora no pré-voo não passa e a secretaria recebe uma recusa clara, sem nada gravado. O destino nunca vem da requisição.

O que a tabela de caracteres da impressora não tem sai pelo equivalente mais próximo: travessão vira hífen, aspas curvas viram aspas retas, reticências viram três pontos e uma letra com sinal inexistente na tabela (o "ö" na `cp860`) sai sem o sinal. Assim o nome digitado no celular não chega ao papel com interrogação no meio.

## O que foi testado

- `apps/hub-lan/test/cenario-7-turbo.test.ts`: processo real do Hub e receptor TCP. Código de pré-fila gerado na nuvem, resgate em uma chamada, bytes recebidos iguais aos do comprovante, repetição sem segundo papel, impressora desligada, queda do Hub no meio do envio, segunda via, turno de caixa e PDF.
- `apps/api/test/impressoes.test.ts`: pedidos simultâneos, identificador reaproveitado, posição atualizada, falha do transporte, Hub sem impressora, perfis, inscrição não paga, turno aberto, outro rodeio, recibo de premiação e proteção do registro no banco.
- `packages/thermal/test/impressos.test.ts` e `validation/sqlite_check.py`: conteúdo nas duas larguras e gatilhos da tabela.

**Ainda não comprovado:** papel saindo de uma impressora física, acentos e QR Code no equipamento do local, corte automático e o modo `SPOOLER` com uma fila CUPS real. O receptor TCP dos testes aceita qualquer byte; uma impressora sem papel também costuma aceitar.
