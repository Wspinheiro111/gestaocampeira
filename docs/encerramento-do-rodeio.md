# Encerramento do rodeio e uso do mesmo Hub no rodeio seguinte

A SPEC prevê a situação `ENCERRADO`, mas não descreve quem encerra nem por qual rota. Sem isso, o Hub nunca devolveria os créditos reservados nem receberia os cadastros atualizados do próximo rodeio. O que está aqui é uma extensão.

## Encerrar

| Rota (só no Hub) | Quem | Efeito |
|---|---|---|
| `GET /rodeios/:id/encerrar-operacao` | Patrão, diretor campeiro | Prévia com impedimentos, alertas e a versão que precisa voltar na confirmação. |
| `POST` no mesmo caminho | Patrão, diretor campeiro, com motivo | Encerra o rodeio e devolve os créditos que sobraram. |

**Impede:** volta que ainda não foi homologada e pagamento online esperando decisão.

**Só avisa:** modalidade com inscrição paga e nenhuma disputa decidida, volta preparada que não foi disputada, campeã sem prêmio assinado, prêmio assinado e não pago, turno de caixa aberto. A pessoa confirma sabendo, e os avisos ficam na auditoria junto com o motivo.

Se algo mudar entre a prévia e a confirmação, o Hub recusa e pede uma nova conferência.

**É definitivo.** Não existe reabertura. Depois de encerrar, o rodeio não recebe sorteio, armada, inscrição, homologação nem premiação. O caixa continua abrindo e fechando turno, e prêmio já assinado continua podendo ser pago.

**Sem PIN.** A lista de operações da SPEC que exigem PIN não inclui o encerramento. A sessão de patrão ou diretor e o motivo são obrigatórios.

**Equipe pulada.** Uma volta com equipe pulada não pode ser homologada, e por isso também impede o encerramento. A comissão decide caso a caso: chama de novo ou assina o W.O. com PIN e motivo (`docs/cockpit-narrador.md`).

## Carregar outro rodeio no mesmo Hub

O mesmo comando do primeiro rodeio, `pnpm --filter @gestao-campeira/hub-lan carregar <rodeio>`, serve para um Hub que já fez outro (`POST /api/v1/sync/bootstrap/:rodeioId`), com estas condições:

- **Tudo enviado.** Se a nuvem ainda não recebeu algum registro deste Hub, a carga é recusada. Um registro atrasado pode mudar cadastro ou criar crédito que o rodeio novo precisa levar.
- **O banco certo.** O Hub informa até que número foi o seu diário (`ultima_seq`) e a nuvem compara com o que recebeu dessa identidade. Banco vazio ou trocado com o mesmo `HUB_DEVICE_ID` é recusado na hora. Um computador que foi trocado por outro também é. Antes, a nuvem aceitaria a carga e recusaria todos os eventos no meio do rodeio.
- **Cadastro diferente só com o Hub livre.** Vale a versão da nuvem para entidade, contas, PINs e competidores. Se houver diferença e outro rodeio ainda estiver em andamento neste Hub, a carga é recusada, para não trocar um PIN ou um nome por baixo da prova.
- **Competidor mantém o identificador do Hub.** Quem se cadastrou neste balcão pode ter outro identificador na nuvem. O Hub continua com o seu, e a nuvem traduz pelo CPF.

Uma versão antiga do Hub não consegue assumir rodeio numa nuvem atualizada, porque não envia `ultima_seq`. Atualize os dois juntos.

## O que foi testado

`apps/api/test/segundo-rodeio.test.ts`, com nuvem e Hub reais: papéis, motivo curto, prévia antiga, volta aberta, confirmação simultânea, reenvio, evento adulterado, prêmio pago depois do encerramento, devolução da reserva, PIN trocado na nuvem entre os rodeios, competidora com identificadores diferentes, banco trocado, dois rodeios no mesmo Hub e dois Hubs ao mesmo tempo.

Se o banco do Hub se perder no meio de um rodeio, siga [Troca do computador do parque](troca-do-computador.md).
