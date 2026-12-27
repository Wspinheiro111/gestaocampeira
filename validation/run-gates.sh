#!/usr/bin/env bash
# Execute on Node 22 with access to the npm registry. Uses a disposable local database.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."
work="$(mktemp -d)"
trap 'rm -rf -- "$work"' EXIT
export NODE_ENV=test
export DATABASE_URL="file:$work/gate.db"
unset DATABASE_AUTH_TOKEN
run() {
  printf '\n$'; printf ' %q' "$@"; printf '\n'
  "$@"
}
run pnpm install --frozen-lockfile
run pnpm --filter @gestao-campeira/db db:migrate
run pnpm --filter @gestao-campeira/db db:seed
# Repeat both commands against the same database to check replay safety.
run pnpm --filter @gestao-campeira/db db:migrate
run pnpm --filter @gestao-campeira/db db:seed
run pnpm typecheck
run pnpm test
printf '\nGate da Etapa 1 concluído sem erros.\n'
