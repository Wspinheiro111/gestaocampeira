#!/usr/bin/env bash
# Produz candidato em uma pasta NOVA, sem tocar nas migrations existentes.
# Requer instalação real das dependências (pnpm install).
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."
if [[ $# != 1 ]]; then printf 'Uso: %s <pasta nova de saída>\n' "$0" >&2; exit 2; fi
output="$(realpath -m -- "$1")"
if [[ -e "$output" ]]; then printf 'A pasta de saída já existe: %s\n' "$output" >&2; exit 2; fi
work="$(mktemp -d)"
trap 'rm -rf -- "$work"' EXIT
export DRIZZLE_OUTPUT_DIR="$work/generated"
pnpm --filter @gestao-campeira/db exec drizzle-kit generate --config=drizzle.config.ts --name=initial
python3 validation/verify-baseline.py packages/db/drizzle/0000_initial.sql "$work/generated"
python3 validation/sqlite_check.py "$work/generated/0000_initial.sql"
mkdir -p "$(dirname "$output")"
cp -r "$work/generated" "$output"
printf '\nCandidato estruturalmente verificado: %s\n' "$output"
printf 'Não substitui a migration existente automaticamente. Revisar e testar com LibSQL antes de adotar.\n'
