# Instalação do computador do parque

O computador do parque comanda o rodeio e funciona sem internet. Quem instala é a pessoa que cuida dele, com um comando que o painel mostra. Não há arquivo de configuração para editar.

## Instalar

Precisa de um notebook ou computador com **Ubuntu 24.04 de 64 bits**, na tomada, com internet e na mesma rede dos tablets. Windows não é aceito pelo instalador.

1. No painel da nuvem, o patrão ou o diretor campeiro abre **Computadores do parque**, dá um nome e toca em **Gerar o código**. O código serve para um computador só e vence em 24 horas.
2. No computador do parque, abra o Terminal, cole o comando que apareceu e aperte Enter:

   ```bash
   wget -qO- https://<nuvem>/instalar | sudo bash -s -- <código>
   ```

3. Responda às perguntas, se houver: em que rede ficam os tablets, qual é a impressora e se o papel de teste saiu certo.
4. Espere a conferência. O painel mostra o mesmo resultado.

O comando baixa um pacote de cerca de 110 MB, confere a soma de verificação, instala o que falta no Ubuntu, liga os programas e confere tudo. Se a internet cair, rode de novo: o que já veio não é baixado outra vez.

Faça o mesmo em um segundo computador e deixe-o de reserva. É ele que entra se o principal se perder ([troca do computador](troca-do-computador.md)).

### O que a conferência olha

Rede, certificado, telas, programa do rodeio, nuvem, relógio, impressora, energia e espaço em disco. Cada item sai como **certo**, **atenção** (dá para trabalhar) ou **FALHA** (não comece o rodeio assim). O computador se confere sozinho a cada minuto e avisa a nuvem quando algo muda.

"Impressora certa" quer dizer que ela responde. Só o papel na mão diz se imprime bem.

## Preparar os aparelhos

Cada tablet, notebook ou celular que abre as telas do parque precisa confiar uma vez no certificado do CTG. O número da rede local não pode ter um certificado comum da internet.

- **Com internet, antes do dia:** no painel, **Certificado para os aparelhos** mostra o QR Code e o passo a passo para Android, iPad e Windows. É o caminho preferido, porque o arquivo vem protegido.
- **No parque, sem internet:** abra `http://<número do computador>` no aparelho.

O certificado é do CTG, e não do computador: principal e reserva usam o mesmo. Trocar de computador não obriga ninguém a voltar aos tablets.

**Antes da primeira prova, entre uma vez em cada aparelho, inclusive no tablet reserva.** Depois de iniciar a operação, quem vai trabalhar nele digita o próprio PIN. O aparelho passa a ser conhecido naquele rodeio e continua entrando mesmo que alguém erre muitos PINs em outro. Um aparelho novo, nessa hora, pode ter de esperar até 15 minutos. Quem já entrou segue trabalhando.

## No dia do rodeio

Depois do pré-voo e do início da operação no painel:

```bash
sudo campeira carregar
```

| Comando | Para quê |
| :--- | :--- |
| `sudo campeira conferir` | Confere tudo de novo, na hora. |
| `sudo campeira carregar` | Traz o rodeio que começou, ou refaz o de um computador trocado. |
| `sudo campeira impressora` | Procura a impressora, imprime um teste e guarda a escolha. Aceita o número dela: `sudo campeira impressora 192.168.0.50`. |
| `sudo campeira endereco` | Mostra o endereço que os aparelhos abrem. |
| `sudo campeira atualizar` | Instala a versão nova. Recusa se houver rodeio em andamento. Publique antes a nuvem: ela precisa conhecer o que o parque envia. |
| `sudo campeira registros` | Mostra os últimos registros dos programas, para quem dá suporte. |

## O que acontece sozinho

- **Faltou luz.** Os programas voltam quando o computador liga, com tudo o que estava gravado.
- **O roteador mudou o número.** O que está guardado em cada tablet fica preso ao endereço. Por isso o computador mantém o número que os aparelhos conhecem e usa o novo só para conversar com o roteador. Leva até um minuto. Para adotar o número novo de vez: `sudo campeira endereco --usar-atual`.
- **O reserva assumiu.** Ele passa a atender no número do que saiu, desde que o antigo esteja fora da rede. Se alguém ainda responder nesse número, ele avisa e espera.
- **A versão nova não ligou.** O programa volta para a anterior, com o banco de antes.

## Refazer a identificação

Para dar outra identificação a um computador já instalado, gere um código novo e rode o comando com `--recomecar` no fim. O banco anterior fica guardado em `/var/lib/campeira/copias`. O programa recusa se o computador comanda um rodeio em andamento ou se ainda tem registro que a nuvem não recebeu.

**Retirar** um computador no painel cancela a senha dele na hora. O próximo computador instalado pode sair com um certificado novo, porque o antigo deixa de ser confiável; a tela avisa.

## Preparar a nuvem

O painel só gera código quando a nuvem tem as três variáveis:

| Variável | Uso |
| :--- | :--- |
| `HUB_INSTALL_SECRET` | 32 caracteres ou mais. Dele saem a senha de cada computador e a autoridade de certificados de cada CTG. **Trocar esse segredo desliga todos os computadores já instalados e obriga a refazer o certificado em todos os aparelhos.** Guarde uma cópia fora do servidor. |
| `PARQUE_PACOTE_DIR` | Pasta com o pacote e o `manifesto.json`. |
| `PUBLIC_API_URL` | Endereço `https://` da nuvem. Entra no comando e no roteiro. |

O pacote é montado em Linux de 64 bits, com os endereços que vão dentro das telas:

```bash
NEXT_PUBLIC_CLOUD_API_URL=https://... NEXT_PUBLIC_PORTAL_URL=https://... pnpm pacote:parque --saida <pasta>
```

A versão sai do conteúdo: o mesmo código e os mesmos endereços dão a mesma versão. Depois de montar outro pacote, religue a nuvem. Node e Caddy vão dentro dele, em versões fixas e conferidas por soma de verificação (`infra/parque/montar-pacote.mjs`).

## Como funciona

| Onde | O que fica |
| :--- | :--- |
| `/opt/campeira/versoes` | Programa de agora e o anterior. `/opt/campeira/atual` aponta para o ligado. |
| `/etc/campeira` | Configuração, senha e certificado. Só o administrador da máquina lê os segredos. |
| `/var/lib/campeira/banco` | Banco do Hub. |
| `/var/lib/campeira/copias` | Cópias feitas antes de atualizar ou recomeçar. Nenhuma é apagada sozinha. |

São três serviços do sistema (`campeira-hub`, `campeira-telas` e `campeira-entrada`) e um vigia, que passa a cada minuto. Hub e telas só atendem dentro da própria máquina; a rede chega pela entrada, com HTTPS. A máquina deixa de dormir sozinha, e o firewall do Ubuntu, se estiver ligado, passa a aceitar as portas 80 e 443.

| Rota da nuvem | Quem | O que faz |
| :--- | :--- | :--- |
| `GET /instalar` | Aberta | Roteiro com o endereço da nuvem já escrito. |
| `GET /api/v1/parque/pacote` e `/pacote/:arquivo` | Aberta | Versão, tamanho, soma e o arquivo. Aceita continuar de onde parou. |
| `POST /api/v1/instalacao` | Código | Troca o código pela identificação, uma vez. Repetir o mesmo pedido devolve a mesma resposta. |
| `POST /api/v1/instalacao/situacao` | Computador | Conferência, versão, endereço e certificado. |
| `GET /api/v1/sync/rodeios` | Computador | O que ele pode carregar ou refazer agora. |
| `GET /api/v1/parque/:deviceId/certificado` | Aberta | Só a parte pública do certificado. |
| `/api/v1/entidade/computadores` | Patrão, diretor campeiro | Lista, código, cancelamento e retirada. |

No Hub, `GET /api/v1/sync/situacao` responde ao próprio computador, e `GET /api/v1/parque/inicio` alimenta a primeira tela, sem PIN e só com nomes de rodeio e de cancha.

## O que foi testado

| Teste | O que prova |
| :--- | :--- |
| `apps/web/test/e2e/instalacao.mjs` | Duas máquinas com Ubuntu 24.04 vazio, em contêiner com systemd, instaladas pelo comando do painel. Queda da internet no meio do download, comando repetido, certificado novo no navegador, rodeio carregado, armadas lançadas com queda de internet e de luz, número trocado pelo roteador, atualização, versão estragada que volta sozinha e troca pelo reserva. |
| `apps/web/test/e2e/computadores.mjs` | A tela do painel, do código à retirada. |
| `apps/api/test/parque*.test.ts` | Código, validade, repetição, isolamento entre CTGs, retirada, troca e as rotas do Hub. |
| `apps/hub-lan/test/parque.test.ts` | Certificados, escolha de endereço, configuração e conferência. |

## O que falta provar

- **Computador de verdade.** O teste usa contêineres: não prova notebook, Wi-Fi, tampa fechada, corte de energia real nem o Ubuntu com ambiente gráfico.
- **Impressora de verdade**, na rede ou no cabo USB.
- **Certificado em tablet Android, iPad e Windows de verdade.** Só o Chromium do teste foi conferido.
- **Firefox e Edge do próprio computador.** O instalador ensina os navegadores a confiar no certificado pelas regras de cada um. A do Chrome foi conferida à parte, na versão 159; a do Firefox e a do Edge, não.
