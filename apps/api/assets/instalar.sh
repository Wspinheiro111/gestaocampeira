#!/usr/bin/env bash
#
# Instala ou atualiza o computador do parque do Gestão Campeira.
# O painel mostra o comando pronto, em Computadores do parque. A nuvem escreve aqui o próprio endereço ao entregar este arquivo.
#
# O que ele faz: baixa um pacote fechado, confere se chegou inteiro, abre em /opt/campeira e chama o programa que está lá dentro.
# Tudo o que muda neste computador fica com esse programa. Rodar de novo é seguro: o que já está pronto não é refeito.
set -euo pipefail

NUVEM="__NUVEM__"
PASTA=/opt/campeira

passo() { printf '\n> %s\n' "$1"; }
falhar() { printf '\n%s\n' "$1" >&2; exit 1; }

conferir_maquina() {
  [ "$(id -u)" -eq 0 ] || falhar "Rode com sudo, do jeito que o comando aparece no painel."
  [ "$(uname -s)" = Linux ] && [ "$(uname -m)" = x86_64 ] || falhar "O computador do parque precisa ser um Linux de 64 bits, em processador Intel ou AMD. Este é $(uname -s) $(uname -m)."
  [ -d /run/systemd/system ] && command -v apt-get >/dev/null || falhar "Use um computador com Ubuntu 24.04 instalado. Este sistema não é compatível."
  local sistema
  sistema=$(. /etc/os-release && printf '%s %s' "${ID:-}" "${VERSION_ID:-}")
  [ "$sistema" = "ubuntu 24.04" ] || printf '\nAviso: este computador usa %s. A instalação foi testada no Ubuntu 24.04, e segue assim mesmo.\n' "${sistema:-um sistema que não se identifica}"
}

# No Ubuntu comum já vem quase tudo. Só procura pacote quando falta algum programa.
completar_sistema() {
  local item faltam=()
  for item in wget:wget openssl:openssl ip:iproute2 ss:iproute2 ping:iputils-ping lpadmin:cups lpstat:cups-client update-ca-certificates:ca-certificates; do
    command -v "${item%%:*}" >/dev/null || faltam+=("${item#*:}")
  done
  [ ${#faltam[@]} -eq 0 ] && return
  passo "Instalando o que falta no sistema: ${faltam[*]}"
  # Computador recém-ligado costuma estar se atualizando sozinho. Espera a vez em vez de desistir.
  export DEBIAN_FRONTEND=noninteractive NEEDRESTART_MODE=a
  apt-get -qq -o DPkg::Lock::Timeout=600 update </dev/null || falhar "O Ubuntu não conseguiu consultar os programas dele. Confira a internet e rode de novo."
  apt-get -qq -y -o DPkg::Lock::Timeout=600 install "${faltam[@]}" </dev/null >/dev/null || falhar "O Ubuntu não conseguiu instalar ${faltam[*]}. Confira a internet e rode de novo."
}

campo() { sed -nE "s/.*\"$1\":\"?([0-9A-Za-z][0-9A-Za-z._-]*)\"?[,}].*/\1/p" <<<"$manifesto"; }

baixar_pacote() {
  local arquivo bytes sha256 livres parte manifesto progresso=()
  manifesto=$(wget -qO- --tries=3 --timeout=20 "$NUVEM/api/v1/parque/pacote") || falhar "$NUVEM não respondeu. Confira a internet deste computador e rode de novo."
  versao=$(campo versao) arquivo=$(campo arquivo) bytes=$(campo bytes) sha256=$(campo sha256)
  [[ $versao && $arquivo && $bytes =~ ^[0-9]+$ && $sha256 =~ ^[0-9a-f]{64}$ && $(campo sistema) = linux-x64 ]] || falhar "A nuvem não informou direito qual é o programa. Avise quem cuida do sistema."
  destino="$PASTA/versoes/$versao"
  [ -x "$destino/campeira" ] && { passo "O programa $versao já está neste computador"; return; }

  passo "Baixando o programa $versao, $((bytes / 1048576)) MB"
  install -d -m 755 "$PASTA" "$PASTA/versoes" "$PASTA/baixados"
  # Aberto, o pacote ocupa cerca de quatro vezes o que pesa fechado, e o banco e as cópias também precisam de lugar.
  livres=$(df --output=avail -B1 "$PASTA" | tail -n 1)
  [ "$livres" -gt $((bytes * 6 + 1073741824)) ] || falhar "Falta espaço no disco. Libere pelo menos $(((bytes * 6 + 1073741824) / 1073741824 + 1)) GB e rode de novo."
  parte="$PASTA/baixados/$arquivo"
  find "$PASTA/baixados" -mindepth 1 -maxdepth 1 ! -name "$arquivo" -delete
  # Se a internet cair no meio, continua de onde parou, agora ou na próxima vez que rodar.
  if [ "$(stat -c %s "$parte" 2>/dev/null || echo 0)" -ne "$bytes" ]; then
    [ -t 2 ] && progresso=(--show-progress)
    wget -c -q "${progresso[@]}" --tries=30 --waitretry=10 --timeout=30 --retry-connrefused --retry-on-host-error -O "$parte" "$NUVEM/api/v1/parque/pacote/$arquivo" || falhar "A internet caiu antes de terminar. O que já veio está guardado: rode o mesmo comando de novo."
  fi
  if ! printf '%s  %s\n' "$sha256" "$parte" | sha256sum --check --status; then
    rm -f "$parte"
    falhar "O programa chegou com defeito e foi descartado. Rode o mesmo comando de novo."
  fi

  passo "Abrindo o programa"
  local nova="$PASTA/versoes/.nova"
  rm -rf "$nova" && mkdir -m 755 "$nova"
  tar -xzf "$parte" -C "$nova" --no-same-owner
  [ "$(cat "$nova/versao")" = "$versao" ] || falhar "O pacote não é o que a nuvem anunciou. Avise quem cuida do sistema."
  sync -f "$nova"
  mv -T "$nova" "$destino"
  rm -f "$parte"
}

principal() {
  local versao destino
  conferir_maquina
  completar_sistema
  install -d -m 755 "$PASTA"
  exec 9>"$PASTA/.instalando"
  flock -n 9 || falhar "Outra instalação está em andamento neste computador. Espere ela terminar."
  baixar_pacote
  # O comando chega por um cano, então as perguntas precisam voltar para o teclado. Sem teclado, o programa não pergunta nada.
  if { : </dev/tty; } 2>/dev/null; then "$destino/campeira" instalar --nuvem "$NUVEM" "$@" </dev/tty; else "$destino/campeira" instalar --nuvem "$NUVEM" "$@" </dev/null; fi
}

# Só começa depois de o arquivo inteiro ter chegado: uma queda no meio do caminho não deixa meia instalação.
principal "$@"
