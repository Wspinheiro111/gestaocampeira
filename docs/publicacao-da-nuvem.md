# Publicação da nuvem

A nuvem inteira roda em um servidor só: painel, portal, inscrição online, cópia do rodeio e o pacote que instala o computador do parque. Um comando, `nuvem`, instala, publica versão nova, copia, restaura e mostra a situação.

## O que é preciso

| Item | Por quê |
| :--- | :--- |
| Servidor com **Ubuntu 24.04 de 64 bits (x86_64)**, 4 GB de memória e 12 GB livres no disco | Ligado, o sistema usa menos de 500 MB. A memória maior é para compilar cada versão, que passa de 1,5 GB. |
| Domínio com registro **A** apontando para o número do servidor, **sem registro AAAA** | O certificado do endereço seguro sai por ele. O sistema só atende em IPv4. |
| Portas 80 e 443 livres no servidor e abertas no painel da hospedagem | São as únicas usadas. O firewall `ufw` não vale para elas, porque o Docker passa por fora dele. Se outro sistema já usa as duas, veja [servidor que já tem outros sistemas](#servidor-que-já-tem-outros-sistemas). |
| Conta de envio de e-mail (SMTP) | Convites, "esqueci a senha" e avisos de queda. |
| Balde S3 em **outra empresa** que não a do servidor | Cópia de segurança fora dali. **Crie o balde antes**, no painel de quem guarda. |

## Instalar

```bash
curl -fsSL https://get.docker.com | sudo sh
sudo git clone <repositório> /opt/gestaocampeira
sudo /opt/gestaocampeira/infra/nuvem/nuvem instalar --dominio sistema.exemplo.com.br --email pessoa@exemplo.com.br
```

Os segredos nascem na instalação e ninguém precisa digitá-los. Se parar no meio, corrija o que a mensagem diz e repita o mesmo comando.

Depois, um de cada vez. Cada comando pergunta o que precisa, confere antes de aplicar e volta aos valores de antes se o sistema não ligar com os novos:

| Comando | Para quê |
| :--- | :--- |
| `sudo nuvem acesso "Nome" email` | Mostra o link com que a primeira pessoa da administração cria a senha. |
| `sudo nuvem email` | Liga o envio de e-mail e manda um teste. |
| `sudo nuvem copia-externa` | Liga a cópia fora do servidor e faz a primeira. O endereço tem o formato `s3:https://servidor/balde`. |
| `sudo nuvem folha` | Mostra a **folha de recuperação**. Anote e guarde fora do servidor. |
| `sudo nuvem pagamento` | Liga o Asaas ou o Mercado Pago, de testes ou de produção. Rodado uma vez para cada, ficam os dois ([conta de recebimento](conta-de-recebimento.md)). |
| `sudo nuvem gestaoctg` | Liga o GestãoCTG ([ligação](ligacao-gestaoctg.md)). |
| `sudo nuvem ajustar VIGIA_SINAL_URL` | Endereço de um serviço de fora que avisa quando o servidor inteiro some. |

Sem a folha de recuperação e sem a cópia externa, perder o servidor é perder tudo o que estava nele. A senha das cópias não tem segunda via.

### Servidor que já tem outros sistemas

Se um **Traefik** já é o dono das portas 80 e 443, como no modelo "Docker and Traefik" da Hostinger, a nuvem entra atrás dele. O Docker já está lá, então pule a primeira linha da instalação, que atualizaria o Docker e pararia os outros sistemas por alguns instantes:

```bash
sudo git clone <repositório> /opt/gestaocampeira
sudo /opt/gestaocampeira/infra/nuvem/nuvem instalar --dominio sistema.exemplo.com.br --email pessoa@exemplo.com.br --entrada traefik
```

O comando só lê com o que o Traefik foi ligado e não muda nada nele nem nos vizinhos. Sem a opção, ele percebe as portas ocupadas e para antes de mexer em qualquer coisa. A escolha fica gravada e vale para as publicações seguintes. Ao recuperar em outro servidor, diga de novo.

| O que o Traefik precisa ter | Por quê |
| :--- | :--- |
| Estar em contêiner, na rede do servidor (`network_mode: host`) | É assim que ele alcança a nuvem sem ela abrir porta, e que se sabe de quem aceitar o endereço do visitante. |
| Procurar os sistemas pelo Docker, atender a porta 443 e tirar certificado sozinho, tudo escrito no comando dele | De lá o instalador tira o nome da porta e de quem dá o certificado. Configuração em arquivo não é lida. |

O que muda nesse modo:

- O certificado e o desvio de `http` para `https` são do Traefik. Os registros dele saem com `sudo docker logs`, e o comando mostra o nome certo.
- O domínio pode ter registro AAAA, desde que aponte para o mesmo servidor.
- Existe um quinto programa, a **espera**, entre o Traefik e a entrada, que nunca para. Enquanto a entrada está fechada, numa troca de versão ou numa volta de cópia, é ele quem responde "tente de novo". Sem ele o Traefik diria que o endereço não existe, e as telas tomariam isso por recusa.
- Compilar uma versão ocupa o processador e mais de 1,5 GB de memória por alguns minutos. Os vizinhos continuam no ar, mas podem ficar mais lentos. Prefira um horário calmo.

## No dia a dia

`sudo nuvem situacao` mostra o que está no ar, a idade das cópias e o que falta ligar. `sudo nuvem` sozinho mostra todos os comandos.

### Publicar versão nova

```bash
sudo nuvem publicar
```

A versão nova é baixada e compilada com a antiga no ar. Só então o sistema para, o banco é fotografado e atualizado, e a versão nova liga. A porta de entrada só abre depois que tudo responde. No teste, isso deixou o sistema poucos segundos fora do ar.

Se a versão nova não ligar, a antiga volta sozinha com o banco de antes, e o comando mostra os registros do que falhou. Se a luz cair no meio, `sudo nuvem ligar` termina a volta.

**A nuvem primeiro e o computador do parque logo em seguida**, com `sudo campeira atualizar`, antes de iniciar o próximo rodeio. Um parque mais novo que a nuvem pode ficar com o envio parado até ela ser atualizada.

**Não publique durante um rodeio.** O computador do parque segue sem a nuvem, mas a inscrição online e o portal param nesse intervalo.

### Cópias de segurança

| O quê | Quando |
| :--- | :--- |
| Cópia do banco e da configuração, cifrada, no servidor e fora dele | A cada 15 minutos |
| Ensaio: a cópia mais nova é trazida de volta, aberta e conferida inteira | Uma vez por dia |
| O que fica guardado | Todas de 6 horas, uma por hora de 2 dias e uma por dia de 35 dias |

`sudo nuvem restaurar ultima` põe o sistema como estava na cópia mais nova. `sudo nuvem copias` lista as outras. O banco que estava no lugar não é apagado: fica em `banco/guardados`.

**O que volta e o que não volta.** O computador do parque reenvia sozinho o que a nuvem perdeu ([sincronização](estado-sincronizacao.md)). O que só existia na nuvem e nasceu depois da última cópia não volta: cadastro, inscrição online, início de rodeio e aviso de pagamento. Depois de restaurar, confira no painel do Asaas os pagamentos recebidos nesse intervalo.

### Se o servidor se perder

Em um servidor novo, com o Docker instalado, o repositório baixado e o domínio já apontando para ele:

```bash
sudo /opt/gestaocampeira/infra/nuvem/nuvem instalar --recuperar --dominio sistema.exemplo.com.br --email pessoa@exemplo.com.br
```

O comando pergunta os quatro valores da folha e traz o banco, a configuração e os segredos. Os computadores do parque continuam valendo.

### Avisos

O vigia confere a cada minuto o endereço, as telas, o certificado, o disco, as cópias e o ensaio. Ele pergunta pelo endereço público, como quem usa. Um problema vira e-mail com o que fazer, repete uma vez por dia e avisa quando passa.

O vigia mora no mesmo servidor: se ele inteiro cair, não há quem escreva. Por isso existe o sinal de vida, `VIGIA_SINAL_URL`. A cada 5 minutos, só com tudo certo, ele chama esse endereço. Quando para de chamar, o serviço de fora avisa.

## Onde fica cada coisa

| Onde | O que é |
| :--- | :--- |
| `/etc/campeira-nuvem/nuvem.env` | Configuração e segredos. Só o sistema lê. Mude pelo comando, não à mão. |
| `/var/lib/campeira-nuvem/banco` | Banco. `guardados` tem os bancos trocados por uma publicação ou restauração. |
| `/var/lib/campeira-nuvem/copias` | Cópias cifradas deste servidor. |
| `/var/lib/campeira-nuvem/versoes` | Receita da versão no ar e da anterior. |
| `/var/lib/campeira-nuvem/publicacoes.log` | O que cada publicação e restauração fez. |

`HUB_INSTALL_SECRET` não muda nunca: dele saem a senha e o certificado de cada computador do parque ([instalação](instalacao-do-parque.md)). `COPIA_SENHA` também não: sem ela as cópias antigas não abrem. O comando recusa trocar os dois.

São quatro programas em contêiner. Só a **entrada** (Caddy) tem porta aberta, e nem ela quando há um Traefik na frente; **telas**, **API** e **vigia** falam por dentro. Telas, API e vigia rodam sem administrador e sem poder mudar o próprio código. A receita está em `infra/docker-compose.cloud.yml` e `infra/nuvem`, e o que muda atrás de um Traefik está em `infra/docker-compose.traefik.yml`.

## Diferença em relação à SPEC

A SPEC (seções 0 e 2) cita `sqld` ou Turso no banco da nuvem. Aqui o banco é um **arquivo LibSQL no disco do servidor**, com o mesmo esquema e as mesmas migrações do Hub, e uma instância só da API. Assim a cópia, a volta e a troca de versão são de um arquivo só, e não há outro serviço para cuidar. O preço é não dividir a carga entre servidores. `sqld` e Turso não foram testados, e a cópia de segurança daqui recusa um banco que não seja arquivo.

## O que foi testado

| Teste | O que prova |
| :--- | :--- |
| `apps/web/test/e2e/nuvem.mjs` | O comando inteiro com Docker de verdade: instalação do zero, certificado emitido por uma autoridade de teste (ACME), primeiro acesso no navegador, e-mail, balde e chave errados, cópia externa, troca de versão, versão estragada, queda no meio da publicação, aviso de queda, volta de uma cópia e recuperação em outro servidor. |
| `apps/web/test/e2e/nuvem-vizinha.mjs` | A instalação num servidor ocupado, com um Traefik de verdade nas portas e outro sistema no ar atrás dele: recusa sem a opção, certificado tirado pelo Traefik, limite de tentativas por visitante, troca de versão, versão estragada e volta de cópia sem nenhuma resposta que as telas tomem por recusa. O vizinho é consultado o tempo todo, não falha e não é reiniciado. |
| `apps/web/test/e2e/do-zero.mjs` | A nuvem instalada pelo comando, um CTG criado pela tela, conta de recebimento, rodeio, inscrição paga e computador do parque instalado em máquina vazia. O Asaas é uma imitação local. |
| `apps/api/test/nuvem*.test.ts` | Foto, cofre, restauração, migração, configuração e regras do vigia. |

## O que falta provar

- **Hospedagem, domínio e Let's Encrypt de verdade.** O teste usa uma autoridade de certificados e um DNS locais.
- **Provedor de e-mail e balde S3 de verdade.** O teste usa servidores locais que falam os mesmos protocolos.
- **Asaas e Mercado Pago de verdade**, com avisos chegando pela internet.
- **Carga de um dia de inscrição.** Não houve teste de carga.
