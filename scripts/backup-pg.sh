#!/usr/bin/env bash
set -euo pipefail

# Sao lưu định kỳ PostgreSQL (Custom format -Fc) kèm SHA-256 & xoay vòng bản cũ.
# Có thể chạy trực tiếp trên host Docker Compose:
#   BACKUP_DIR=/var/backups/nexushub ./scripts/backup-pg.sh

BACKUP_DIR="${BACKUP_DIR:-./backups}"
COMPOSE_FILE="${COMPOSE_FILE:-docker-compose.prod.yml}"
PG_DB="${PG_DB:-nexushub}"
PG_OWNER_USER="${PG_OWNER_USER:-nexushub_owner}"
RETENTION_DAYS="${BACKUP_RETENTION_DAYS:-14}"
TIMESTAMP="$(date -u +%Y%m%dT%H%M%SZ)"
OUT_FILE="${BACKUP_DIR}/nexushub-${PG_DB}-${TIMESTAMP}.dump"

mkdir -p "${BACKUP_DIR}"
chmod 700 "${BACKUP_DIR}"

echo "[backup] Dumping database '${PG_DB}' -> ${OUT_FILE}..."
if [ -n "${DATABASE_BACKUP_URL:-}" ]; then
  pg_dump "${DATABASE_BACKUP_URL}" -Fc --no-owner -f "${OUT_FILE}"
else
  docker compose -f "${COMPOSE_FILE}" exec -T postgres \
    pg_dump -U "${PG_OWNER_USER}" -d "${PG_DB}" -Fc --no-owner > "${OUT_FILE}"
fi

if [ ! -s "${OUT_FILE}" ]; then
  echo "[backup] ERROR: Backup file is empty: ${OUT_FILE}" >&2
  exit 1
fi

if command -v sha256sum >/dev/null 2>&1; then
  sha256sum "${OUT_FILE}" > "${OUT_FILE}.sha256"
else
  shasum -a 256 "${OUT_FILE}" > "${OUT_FILE}.sha256"
fi

echo "[backup] Verifying dump table-of-contents readability..."
if [ -n "${DATABASE_BACKUP_URL:-}" ]; then
  pg_restore --list "${OUT_FILE}" >/dev/null
else
  docker compose -f "${COMPOSE_FILE}" exec -T postgres pg_restore --list < "${OUT_FILE}" >/dev/null
fi

find "${BACKUP_DIR}" -maxdepth 1 -type f \( -name "*.dump" -o -name "*.dump.sha256" \) -mtime "+${RETENTION_DAYS}" -delete || true
ls -lh "${OUT_FILE}" "${OUT_FILE}.sha256"
