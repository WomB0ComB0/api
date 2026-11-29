#!/usr/bin/env bash
#
# Copyright 2026 Mike Odnis
#
# Licensed under the Apache License, Version 2.0 (the "License");
# you may not use this file except in compliance with the License.
# You may obtain a copy of the License at
#
#     http://www.apache.org/licenses/LICENSE-2.0
#
# Unless required by applicable law or agreed to in writing, software
# distributed under the License is distributed on an "AS IS" BASIS,
# WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
# See the License for the specific language governing permissions and
# limitations under the License.
#
# @file Builds the real Hasura image from hasura/Dockerfile, starts it against a throwaway Postgres
# that has database/init/01-schema.sql plus the older rows in tests/legacy-rows.sql, so the image's
# own entrypoint applies hasura/migrations and hasura/metadata over existing data, and runs
# permissions.test.ts against it. CI and local runs use this same script.
#
# Two engines share the database: the image as built (allow-list on), and a second one with the
# allow-list turned off, which shows what the row and column permissions allow on their own.
# Every secret is generated for this run and lives only in the containers' environment.
#
# Usage (from anywhere):
#   hasura/tests/run.sh                            # docker
#   CONTAINER_ENGINE=podman hasura/tests/run.sh    # podman
# Optional: HASURA_TEST_PORT (default 8092), HASURA_OPEN_TEST_PORT (default 8093),
# HASURA_TEST_IMAGE (tag to build).

set -euo pipefail

engine="${CONTAINER_ENGINE:-docker}"
port="${HASURA_TEST_PORT:-8092}"
open_port="${HASURA_OPEN_TEST_PORT:-8093}"
image="${HASURA_TEST_IMAGE:-api-hasura-test:local}"
postgres_image="docker.io/library/postgres:16-alpine"
suffix="$$"
network="api-hasura-test-${suffix}"
db="api-hasura-test-db-${suffix}"
engine_name="api-hasura-test-${suffix}"
open_name="api-hasura-test-open-${suffix}"
hasura_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
schema_dir="$(cd "${hasura_dir}/../database/init" && pwd)"

db_password="$(openssl rand -hex 24)"
admin_secret="$(openssl rand -hex 32)"
jwt_key="$(openssl rand -hex 32)"
jwt_secret="{\"type\":\"HS256\",\"key\":\"${jwt_key}\"}"
database_url="postgres://postgres:${db_password}@postgres:5432/api"

cleanup() {
  local status=$?
  if [ "$status" -ne 0 ]; then
    for name in "$engine_name" "$open_name" "$db"; do
      echo "--- ${name} logs ---"
      "$engine" logs "$name" 2>&1 | tail -n 60 || true
    done
  fi
  "$engine" rm -f "$engine_name" "$open_name" "$db" >/dev/null 2>&1 || true
  "$engine" network rm "$network" >/dev/null 2>&1 || true
  exit "$status"
}
trap cleanup EXIT

wait_for() {
  local label="$1" url="$2" container="$3"
  for _ in $(seq 1 90); do
    if curl --silent --fail --max-time 2 "$url" >/dev/null; then
      return 0
    fi
    if [ "$("$engine" inspect --format '{{.State.Running}}' "$container")" != "true" ]; then
      echo "::error::${label} exited before it became healthy"
      return 1
    fi
    sleep 1
  done
  echo "::error::${label} did not answer ${url} within 90s"
  return 1
}

run_engine() {
  local name="$1" host_port="$2"
  shift 2
  "$engine" run --detach --name "$name" --network "$network" \
    --publish "127.0.0.1:${host_port}:8080" \
    --env HASURA_GRAPHQL_DATABASE_URL="$database_url" \
    --env HASURA_GRAPHQL_ADMIN_SECRET="$admin_secret" \
    --env HASURA_GRAPHQL_JWT_SECRET="$jwt_secret" \
    --env HASURA_GRAPHQL_ENABLE_CONSOLE=false \
    "$@" \
    "$image" >/dev/null
}

"$engine" build --tag "$image" --file "$hasura_dir/Dockerfile" "$hasura_dir"
"$engine" network create "$network" >/dev/null

"$engine" run --detach --name "$db" --network "$network" --network-alias postgres \
  --env POSTGRES_DB=api \
  --env POSTGRES_USER=postgres \
  --env POSTGRES_PASSWORD="$db_password" \
  --volume "${schema_dir}:/docker-entrypoint-initdb.d:ro" \
  "$postgres_image" >/dev/null

# Over TCP, so the init scripts' temporary socket-only server does not count as ready.
db_ready=0
for _ in $(seq 1 60); do
  if "$engine" exec "$db" pg_isready -h 127.0.0.1 -U postgres -d api >/dev/null 2>&1; then
    db_ready=1
    break
  fi
  sleep 1
done
if [ "$db_ready" -ne 1 ]; then
  echo "::error::postgres did not become ready within 60s"
  exit 1
fi

# Links stored before the migrations, which break the field rules they add, so the tests can show
# that such rows keep working.
"$engine" exec --interactive "$db" psql --quiet -v ON_ERROR_STOP=1 -U postgres -d api \
  <"${hasura_dir}/tests/legacy-rows.sql"

# The allow-list comes from the image's own default here, as it does in a deployment.
run_engine "$engine_name" "$port"
wait_for "hasura" "http://127.0.0.1:${port}/healthz" "$engine_name"

# Started after the first engine applied the migrations, so it only re-applies the same metadata.
run_engine "$open_name" "$open_port" --env HASURA_GRAPHQL_ENABLE_ALLOWLIST=false
wait_for "hasura (allow-list off)" "http://127.0.0.1:${open_port}/healthz" "$open_name"

cd "$hasura_dir"
HASURA_URL="http://127.0.0.1:${port}" \
  HASURA_OPEN_URL="http://127.0.0.1:${open_port}" \
  HASURA_ADMIN_SECRET="$admin_secret" \
  HASURA_JWT_KEY="$jwt_key" \
  bun test ./tests/permissions.test.ts
