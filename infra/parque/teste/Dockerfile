# Máquina limpa para testar a instalação do computador do parque: um Ubuntu com systemd e só o que a instalação comum já traz.
# Falta de propósito o servidor de impressão, para o instalador ter de completar o sistema. Onde o teste roda sem internet, ele vai em COMPLETO.
ARG BASE=ubuntu:24.04
FROM ${BASE}
ARG COMPLETO=""
RUN apt-get update && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends systemd systemd-sysv dbus sudo wget ca-certificates openssl iproute2 iputils-ping ${COMPLETO} && rm -rf /var/lib/apt/lists/*
# Quem instala é a pessoa que usa o computador, com sudo, como no Ubuntu de mesa.
RUN useradd --create-home --shell /bin/bash secretaria && echo "secretaria ALL=(ALL) NOPASSWD: ALL" > /etc/sudoers.d/secretaria && systemctl set-default multi-user.target && rm -f /etc/machine-id && touch /etc/machine-id
STOPSIGNAL SIGRTMIN+3
CMD ["/sbin/init"]
