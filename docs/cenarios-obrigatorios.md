# Cenários obrigatórios da SPEC (seção 10)

Onde cada cenário é exercitado. Um teste automatizado verde não aprova equipamento físico, operação oficial nem segurança.

## Gate da Etapa 3

| Cenário | Teste | Como roda |
| :--- | :--- | :--- |
| 2. Multi-cancha isolada | `apps/hub-lan/test/cenarios-2-e-3-cancha.test.ts` | Processo real do Hub, seis telas Socket.IO, duas canchas julgando ao mesmo tempo. |
| 3. Ponteiro de membro em quarteto | O mesmo arquivo | Processo derrubado com `SIGKILL` depois do segundo laçador e religado. |
| 7. Modo turbo e pré-fila | `apps/hub-lan/test/cenario-7-turbo.test.ts` | Código gerado na nuvem, resgate no processo real do Hub e bytes ESC/POS recebidos por TCP. |
| 9. Lastro anti-chargeback | `apps/api/test/cenario-9-lastro.test.ts` | Aceite no checkout, presença na chamada e as duas provas na nuvem. |
| 10. PIN no servidor | `apps/api/test/homologar.test.ts`, `apps/api/test/racha.test.ts` | PIN ausente, curto, errado e de outro perfil; auditoria com `pin_verificado = 1`. |
| 13. Portão pré-voo | `apps/hub-lan/test/cenario-13-pre-voo.test.ts`, `apps/web/test/e2e/pre-voo.mjs` | Recusa 409, os seis testes e a liberação, também pelo navegador com HTTPS. |
| 15. Idempotência | `apps/api/test/cenario-15-idempotencia.test.ts` | O mesmo lote e o mesmo aviso de Pix três vezes; compara todas as linhas de todas as tabelas. |
| 18. Atraso anti-gafe | `apps/api/test/placar.test.ts`, `apps/web/test/e2e/midia.mjs` | Desfazer dentro do atraso, inclusive com reinício do Hub. Na tela, `apps/web/test/e2e/midia.mjs`: o lançamento desfeito não aparece no telão nem na transmissão. |
| 20. Isolamento e botão de pânico | `apps/api/test/sessao.test.ts`, `apps/api/test/contingencia.test.ts`, `apps/api/test/contingencia-carga.test.ts` | Entidades separadas; PDF e CSV com 300 inscrições e 1.200 armadas. |

## Gate da Etapa 2

| Cenário | Teste |
| :--- | :--- |
| 4. Porteira aberta | `packages/engines/test/secretaria.test.ts`, `apps/api/test/balcao.test.ts`, `apps/web/test/e2e/secretaria-balcao.mjs` |
| 5. Cavalo compartilhado | `packages/engines/test/secretaria.test.ts`, `apps/api/test/balcao-cavalo.test.ts` |
| 6. Duelo | `packages/engines/test/cancha.test.ts`, `apps/api/test/balcao.test.ts` |
| 8. Trava D-5 | `packages/engines/test/financas.test.ts`, `apps/api/test/checkout.test.ts` |
| 11. Menor de 18 anos | `packages/contracts/test/contracts.test.ts`, `apps/api/test/prefila.test.ts`, `apps/api/test/checkout.test.ts` |
| 12. Sem dado pessoal em rota pública | `packages/engines/test/secretaria.test.ts`, `apps/api/test/checkout.test.ts`, `apps/web/test/e2e/midia.mjs`, `apps/web/test/e2e/portal.mjs`. Os dois últimos procuram dado pessoal em tudo o que chegou ao navegador. |
| 16 e 17. Todos erram; refugo | `packages/engines/test/cancha.test.ts` |
| 19. Racha e piso | `packages/engines/test/financas.test.ts`, `packages/engines/test/fechamento.test.ts`, `apps/api/test/racha.test.ts` |

## Etapas seguintes

| Cenário | Situação |
| :--- | :--- |
| 14. Offline real no tablet | `apps/web/test/e2e/jurado-offline.mjs` e `jurado-continuidade.mjs` cobrem queda de rede, recarga e envio sem duplicar em Chromium. Falta o tablet físico. |
| 1. Paridade sob caos | Pendente (Etapa 6): `apps/hub-lan/test/chaos-parity.test.ts`. |
