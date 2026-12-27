#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."

pnpm install --frozen-lockfile

# pnpm --filter can skip workspaces without a script and still exit zero.
# Running inside each required package makes a missing script fail the gate.
for pacote in packages/engines packages/thermal; do
  printf '\nValidando %s\n' "$pacote"
  pnpm --dir "$pacote" run test
  pnpm --dir "$pacote" run typecheck
done

printf '\nGate da Etapa 2 concluído sem erros.\n'
