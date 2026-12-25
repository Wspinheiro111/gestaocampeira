# A nuvem do Gestão Campeira em duas imagens: `api`, com o programa, a cópia de segurança e o pacote do computador do parque, e `telas`.
# Quem monta é o comando `nuvem publicar`. O domínio entra na compilação porque as telas saem com o endereço da API escrito nelas.
ARG NODE=node:22.24.0-bookworm-slim@sha256:c88745c2d38bc82ba20d2bdfdb18423b1d2b8968dbcfc6dbae140044ed14b31e
ARG NODE_OBRA=node:22.24.0-bookworm@sha256:9e8b1147e80ab337b0f2f41bfac690fea276ca07260da6131096cee403152d63
ARG RESTIC=restic/restic:0.20.0@sha256:93999df80d4ac6cb148e82d2ef1fe6a81996f17ff535e772723538211b31555a

FROM ${RESTIC} AS restic

FROM ${NODE_OBRA} AS obra
RUN npm install --global pnpm@9.15.9
ENV CI=true NEXT_TELEMETRY_DISABLED=1 npm_config_store_dir=/deposito/pnpm XDG_CACHE_HOME=/deposito
WORKDIR /obra
COPY . .

# As telas da internet e as do parque são compiladas uma depois da outra: juntas, passariam da memória de um servidor pequeno.
FROM obra AS telas-prontas
ARG DOMINIO
ENV NEXT_PUBLIC_CLOUD_API_URL=https://${DOMINIO} NEXT_PUBLIC_PORTAL_URL=https://${DOMINIO}
RUN --mount=type=cache,target=/deposito,sharing=locked pnpm install --frozen-lockfile --filter @gestao-campeira/web... \
  && NODE_ENV=production TELAS_EM_PACOTE=1 pnpm --filter @gestao-campeira/web build \
  && cp -a apps/web/.next/standalone /telas && cp -a apps/web/.next/static /telas/apps/web/.next/static && cp -a apps/web/public /telas/apps/web/public \
  && chmod -R a+rX /telas

FROM telas-prontas AS parque-pronto
RUN --mount=type=cache,target=/deposito,sharing=locked pnpm pacote:parque --saida /parque && chmod -R a+rX /parque

FROM obra AS programa-pronto
RUN --mount=type=cache,target=/deposito,sharing=locked mkdir /programa && cp -a package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json patches packages /programa/ \
  && mkdir /programa/apps && cp -a apps/api /programa/apps/api && cd /programa && rm -rf apps/api/test packages/*/test && pnpm install --prod --frozen-lockfile --filter @gestao-campeira/api... \
  && chmod -R a+rX /programa

FROM ${NODE} AS base
RUN groupadd --gid 10001 campeira && useradd --uid 10001 --gid 10001 --no-create-home --home-dir /tmp --shell /usr/sbin/nologin campeira
COPY --from=restic /etc/ssl/certs/ca-certificates.crt /etc/ssl/certs/ca-certificates.crt
ENV NODE_ENV=production
ARG VERSAO=desenvolvimento
ENV VERSAO=${VERSAO}

FROM base AS telas
COPY --from=telas-prontas /telas /telas
WORKDIR /telas/apps/web
ENV PORT=3000 HOSTNAME=0.0.0.0 NEXT_TELEMETRY_DISABLED=1
USER 10001:10001
CMD ["node", "server.js"]

FROM base AS api
COPY --from=restic /usr/bin/restic /usr/local/bin/restic
COPY --from=programa-pronto /programa /programa
COPY --from=parque-pronto /parque /parque
WORKDIR /programa/apps/api
USER 10001:10001
CMD ["node", "--import", "tsx", "src/server.ts"]
