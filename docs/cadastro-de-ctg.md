# Cadastro de CTG e acesso

Um CTG novo nasce na tela **Administração do sistema** (`/plataforma`), na nuvem. Quem administra cadastra a entidade, combina a cobrança e convida o patrão. O patrão cria a própria senha e segue sozinho pelo [painel](painel.md).

## O primeiro administrador

A conta da administração não nasce por tela nenhuma. Ela é criada no servidor da nuvem, por quem tem acesso a ele:

```bash
DATABASE_URL=... JWT_SECRET=... WEB_ORIGIN=https://... \
  pnpm --filter @gestao-campeira/api acesso-plataforma "Nome da pessoa" pessoa@exemplo.com.br
```

O comando mostra um endereço para a pessoa criar a senha. Rodar de novo com o mesmo e-mail gera outro endereço e cancela o anterior: é assim que a administração recupera o acesso quando o envio de e-mail está desligado. `JWT_SECRET` precisa ser o mesmo da nuvem, senão o endereço não abre.

A administração fica numa entidade reservada (`plataforma`). O banco recusa administrador em CTG, rodeio na plataforma e troca de função para virar ou deixar de ser administrador. O e-mail precisa ser diferente do e-mail de patrão.

## O que a administração faz

| Área | O que faz |
| :--- | :--- |
| Novo CTG | Nome, identificador, CNPJ, cidade, região tradicionalista, acordo de cobrança e patrão. Se o CTG já usa o GestãoCTG, [o cadastro vem de lá](ligacao-gestaoctg.md). Devolve o convite. |
| Patrões | Inclui, corrige e gera link. Se o e-mail já é da equipe daquele CTG, a pessoa passa a patrão com a senha que tinha. |
| Cadastro e acordo | Mudar o acordo, o CNPJ ou o identificador pede motivo. O acordo vale para os rodeios criados dali em diante. |
| GestãoCTG | [Liga e desliga](ligacao-gestaoctg.md) os dois sistemas, com motivo. |
| Suspender | Ninguém do CTG entra, e a página dos rodeios sai do ar com a inscrição pela internet. Nada é apagado e dá para reativar. Pede motivo. |
| Histórico | Quem fez o quê, com antes e depois. |

A administração não entra no painel do CTG e não vê competidor, inscrição nem pagamento.

## O link de acesso

- **Convite** (pessoa sem senha) vale 7 dias. **Senha nova** vale 24 horas quando alguém gera, e 60 minutos quando a própria pessoa pede.
- Serve uma vez. Gerar outro, trocar o e-mail ou desativar a pessoa cancela o anterior.
- O código fica depois do `#` no endereço, que o navegador não envia ao servidor nem aos registros de acesso. O banco guarda só o identificador, nunca o código.
- Criar a senha pelo link derruba as sessões abertas com a senha antiga.

O patrão gera link para a equipe dele em **Equipe**, sem precisar escolher a senha de ninguém. **Definir senha** continua disponível, mas não derruba sessão aberta: ela vale até vencer, no máximo 8 horas.

### Esqueci minha senha

Fica na entrada por e-mail. Sem envio de e-mail configurado, a tela avisa e manda pedir o link ao patrão ou à administração. Com envio, a resposta é a mesma para e-mail que existe e que não existe.

| Variável | Uso |
| :--- | :--- |
| `SMTP_URL` | `smtps://usuario:senha@servidor:465`. Com `smtp://`, o envio só acontece se o servidor aceitar cifra. |
| `EMAIL_FROM` | Remetente, como `GestãoCampeira <nao-responda@exemplo.com.br>`. |

As duas juntas ligam o envio. O envio foi testado com um servidor SMTP local; falta testar com um provedor real.

## Rotas (prefixo `/api/v1`, só na nuvem)

| Rota | Quem | Regra |
| :--- | :--- | :--- |
| `GET` e `POST /plataforma/entidades` | Administração | Lista; cadastra com o patrão e devolve o convite. |
| `GET /plataforma/entidades/:id` | Administração | Cadastro, patrões, rodeios e histórico. |
| `POST /plataforma/entidades/:id/editar` | Administração | Exige `versao_esperada`; motivo quando muda o acordo, o CNPJ ou o identificador. |
| `POST /plataforma/entidades/:id/situacao` | Administração | Suspende ou reativa, com motivo. |
| `POST /plataforma/entidades/:id/patroes` | Administração | Inclui patrão. |
| `POST /plataforma/entidades/:id/patroes/:pessoaId/editar` | Administração | Nome, e-mail e situação. |
| `POST /plataforma/entidades/:id/patroes/:pessoaId/link` | Administração | Convite ou senha nova. |
| `POST /rodeios/:id/equipe/:pessoaId/link` | Patrão | O mesmo, para a equipe dele. |
| `POST /acesso/consultar`, `/acesso/usar` | Quem tem o link | Mostra de quem é e grava a senha. |
| `POST /acesso/esqueci` | Qualquer pessoa | Pede o link por e-mail. |

Toda mudança tem `client_mutation_id`, recibo na mesma transação e registro em `auditoria_entidades`, que não aceita alteração nem exclusão. As rotas públicas têm limite por endereço de internet.

Teste no navegador: `pnpm --filter @gestao-campeira/web test:e2e:plataforma`.
