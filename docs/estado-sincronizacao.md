# Estado da sincronização

O Hub avisa quem está na rede do parque se os dados já chegaram à nuvem. É informação: nenhuma decisão da prova depende dela, e a cancha continua funcionando em qualquer modo.

O aparelho conecta no Socket.IO do Hub com a sessão da pessoa e envia `rodeio:entrar` com o identificador do rodeio. Só entra quem é da mesma entidade e do mesmo rodeio. Na entrada, e sempre que algo muda, recebe `sistema:sync_status`:

```json
{ "modo": "ONLINE", "pendingEventsCount": 0, "lastSyncAt": "2026-12-22T12:05:33.120Z" }
```

A SPEC (7.2) define os três campos e não lista os valores de `modo`. Foram adotados estes:

| `modo` | Significado | O que fazer |
| :--- | :--- | :--- |
| `ONLINE` | O último ciclo terminou com a nuvem confirmando o que havia para enviar e para ler. | Nada. |
| `OFFLINE` | Não há contato confirmado, por falta de internet, demora ou falha passageira da nuvem. É também o modo inicial. | Nada na cancha. O Hub tenta de novo a cada 2,5 segundos. |
| `RECUSADO` | A nuvem respondeu e não aceitou. Repetir não resolve: credencial errada, nuvem desatualizada ou evento divergente. | Chamar o suporte. A prova segue, mas nada chega à nuvem. |
| `LOCAL` | O Hub está sem nuvem configurada. | Conferir a configuração antes do rodeio. |
| `SUBSTITUIDO` | A direção passou o rodeio para outro computador. Este não lança mais nada. | Desligar este e usar o novo. Ver [Troca do computador do parque](troca-do-computador.md). |

- `lastSyncAt` é o horário do último ciclo completo. Se a leitura funciona e o envio é recusado, o horário não avança. Depois de reiniciar o Hub, ele vem do banco local. Fica nulo se nunca houve confirmação.
- `pendingEventsCount` conta os eventos do rodeio que a nuvem ainda não confirmou.
- O aviso sai quando o modo ou a contagem muda e, sem mudança, no máximo a cada 30 segundos.
- A nuvem não envia este evento, porque não sabe o que está parado no Hub.

Testes: `apps/api/test/sincronizacao.test.ts` e `apps/hub-lan/test/sync.test.ts`. A secretaria e o painel do rodeio mostram o aviso no alto da tela.
