#!/usr/bin/env bash
# Krikbuzz Live — Explicit PostgreSQL Custom-Format Restore (`pg_restore`)
# Safety guards:
# - Requires `--confirm-restore` flag.
# - Refuses to overwrite `krikbuzz_dev` or `krikbuzz_test`.
# - Never prints credentials.
set -euo pipefail

COMPOSE_FILE="${COMPOSE_FILE:-docker-compose.prod.yml}"
ENV_FILE="${ENV_FILE:-.env.production}"
PROJECT_NAME="${COMPOSE_PROJECT_NAME:-krikbuzz-live-prod-local}"
BACKUP_FILE=""
TARGET_DB=""
CONFIRMED="false"

while [[ $# -gt 0 ]]; do
  case "$1" in
    --file)
      BACKUP_FILE="$2"
      shift 2
      ;;
    --target-db)
      TARGET_DB="$2"
      shift 2
      ;;
    --confirm-restore)
      CONFIRMED="true"
      shift
      ;;
    *)
      echo "[restore] Unknown argument: $1" >&2
      echo "Usage: $0 --file <backup.dump> --target-db <db_name> --confirm-restore" >&2
      exit 1
      ;;
  esac
done

if [[ "${CONFIRMED}" != "true" ]]; then
  echo "[restore] Error: Refusing to restore without explicit --confirm-restore flag" >&2
  exit 1
fi
if [[ -z "${BACKUP_FILE}" || ! -f "${BACKUP_FILE}" || ! -s "${BACKUP_FILE}" ]]; then
  echo "[restore] Error: Backup file missing or empty: ${BACKUP_FILE}" >&2
  exit 1
fi
if [[ ! "${TARGET_DB}" =~ ^[a-zA-Z0-9_]+$ ]]; then
  echo "[restore] Error: Invalid target database name: ${TARGET_DB}" >&2
  exit 1
fi
if [[ "${TARGET_DB}" == "krikbuzz_dev" || "${TARGET_DB}" == "krikbuzz_test" || "${TARGET_DB}" == "postgres" ]]; then
  echo "[restore] Error: Refusing destructive restore into protected database ${TARGET_DB}" >&2
  exit 1
fi
if [[ ! -f "${COMPOSE_FILE}" || ! -f "${ENV_FILE}" ]]; then
  echo "[restore] Error: Missing Compose file (${COMPOSE_FILE}) or env file (${ENV_FILE})" >&2
  exit 1
fi

POSTGRES_USER="$(grep -E '^POSTGRES_USER=' "${ENV_FILE}" | tail -n1 | cut -d= -f2- | tr -d '"' | tr -d "'" | tr -d '\r')"
if [[ -z "${POSTGRES_USER}" ]]; then
  echo "[restore] Error: POSTGRES_USER missing in ${ENV_FILE}" >&2
  exit 1
fi

echo "[restore] Restoring ${BACKUP_FILE} into target=${TARGET_DB} (project=${PROJECT_NAME})..."
docker compose -p "${PROJECT_NAME}" -f "${COMPOSE_FILE}" --env-file "${ENV_FILE}" \
  exec -T postgres pg_restore \
  -U "${POSTGRES_USER}" \
  -d "${TARGET_DB}" \
  --no-owner \
  --no-privileges \
  --exit-on-error \
  < "${BACKUP_FILE}"

echo "[restore] Completed cleanly into ${TARGET_DB}."
