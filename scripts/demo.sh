#!/usr/bin/env bash
# Disposable local demo. Do not expose this test server to a network.
set -euo pipefail
cd "$(dirname "$0")/.."
export POSTGRES_PASSWORD="$(openssl rand -hex 24)"
[[ -n "$POSTGRES_PASSWORD" ]]
db=$(docker run -d --rm -e POSTGRES_PASSWORD -e POSTGRES_DB=self_storage_test \
  -p 127.0.0.1::5432 postgres:18-alpine)
trap 'docker stop "$db" >/dev/null' EXIT
for i in {1..60}; do
  if docker exec "$db" pg_isready -h 127.0.0.1 -U postgres -d self_storage_test >/dev/null; then break; fi
  sleep 1
done
docker exec "$db" pg_isready -h 127.0.0.1 -U postgres -d self_storage_test >/dev/null
export TEST_DATABASE_URL="postgresql://postgres:$POSTGRES_PASSWORD@$(docker port "$db" 5432/tcp)/self_storage_test"
unset POSTGRES_PASSWORD
exec_path=./node_modules/.bin/tsx
"$exec_path" e2e/fixture-server.ts
