#!/usr/bin/env bash
# Krikbuzz Live — Production PostgreSQL Custom-Format Backup (`pg_dump -Fc`)
# Never prints passwords or secrets; writes timestamped dumps with mode 0600.
set -euo pipefail

COMPOSE_FILE="${COMPOSE_FILE:-docker-compose.prod.yml}"
ENV_FILE="${ENV_FILE:-.env.production}"
BACKUP_DIR="${BACKUP_DIR:-./backups}"
PROJECT_NAME="${COMPOSE_PROJECT_NAME:-krikbuzz-live-prod-local}"

if [[ ! -f "${COMPOSE_FILE}" ]]; then
  echo "[backup] Error: Compose file not found: ${COMPOSE_FILE}" >&2
  exit 1
fi
if [[ ! -f "${ENV_FILE}" ]]; then
  echo "[backup] Error: Environment file not found: ${ENV_FILE}" >&2
  exit 1
fi

# Read non-secret DB/user identifiers without sourcing/printing passwords.
POSTGRES_DB="$(grep -E '^POSTGRES_DB=' "${ENV_FILE}" | tail -n1 | cut -d= -f2- | tr -d '"' | tr -d "'" | tr -d '\r')"
POSTGRES_USER="$(grep -E '^POSTGRES_USER=' "${ENV_FILE}" | tail -n1 | cut -d= -f2- | tr -d '"' | tr -d "'" | tr -d '\r')"
if [[ -z "${POSTGRES_DB}" || -z "${POSTGRES_USER}" ]]; then
  echo "[backup] Error: POSTGRES_DB and POSTGRES_USER must be set in ${ENV_FILE}" >&2
  exit 1
fi
if [[ "${POSTGRES_DB}" == "krikbuzz_dev" || "${POSTGRES_DB}" == "krikbuzz_test" ]]; then
  echo "[backup] Error: Refusing to run production backup against ${POSTGRES_DB}" >&2
  exit 1
fi

mkdir -p "${BACKUP_DIR}"
chmod 700 "${BACKUP_DIR}"

TIMESTAMP="$(date -u +%Y%m%dT%H%M%SZ)"
OUT_FILE="${BACKUP_DIR}/krikbuzz_${POSTGRES_DB}_${TIMESTAMP}.dump"
TMP_FILE="${OUT_FILE}.tmp"

cleanup() {
  rm -f "${TMP_FILE}"
}
trap cleanup EXIT

echo "[backup] Dumping database=${POSTGRES_DB} from project=${PROJECT_NAME}..."
umask 077
docker compose -p "${PROJECT_NAME}" -f "${COMPOSE_FILE}" --env-file "${ENV_FILE}" \
  exec -T postgres pg_dump -U "${POSTGRES_USER}" -d "${POSTGRES_DB}" -Fc --no-owner --no-privileges \
  > "${TMP_FILE}"

if [[ ! -s "${TMP_FILE}" ]]; then
  echo "[backup] Error: Backup output file is empty" >&2
  exit 1
fi

chmod 600 "${TMP_FILE}"
mv "${TMP_FILE}" "${OUT_FILE}"
trap - EXIT

SIZE_BYTES="$(wc -c < "${OUT_FILE}" | tr -d ' ')"
echo "[backup] Completed: ${OUT_FILE} (${SIZE_BYTES} bytes, mode 0600)"
