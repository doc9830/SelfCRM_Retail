#!/usr/bin/env bash
# Установка host-updater на сервер с Docker Compose.
# Запускать от root: sudo ./deploy/updater/install.sh
#
# Если задан SELCRM_PROJECT_DIR, конфигурация /etc/selfcrm/updater.json
# генерируется автоматически. Иначе копируется config.example.json.
set -euo pipefail

if [[ ${EUID} -ne 0 ]]; then
  echo "Запустите от root: sudo $0" >&2
  exit 1
fi

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

command -v python3 >/dev/null || { echo "Нужен python3" >&2; exit 1; }
command -v docker >/dev/null || { echo "Нужен docker" >&2; exit 1; }
docker compose version >/dev/null || { echo "Нужен Docker Compose v2" >&2; exit 1; }
command -v openssl >/dev/null || { echo "Нужен openssl" >&2; exit 1; }

install -d -m 0755 /opt/selfcrm-updater
install -m 0755 "${HERE}/update.py" /opt/selfcrm-updater/update.py

install -d -m 0750 /etc/selfcrm
install -d -m 0750 /var/lib/selfcrm-updater

if [[ -n "${SELCRM_PROJECT_DIR:-}" ]]; then
  PROJECT_DIR="$(realpath -m "${SELCRM_PROJECT_DIR}")"
  DATA_DIR="$(realpath -m "${SELCRM_DATA_DIR:-${PROJECT_DIR}/data}")"
  UPDATES_DIR="$(realpath -m "${SELCRM_UPDATES_DIR:-${PROJECT_DIR}/updates}")"
  BACKUP_DIR="$(realpath -m "${SELCRM_BACKUP_DIR:-${DATA_DIR}/backups}")"
  DB_FILE="$(realpath -m "${SELCRM_DB_FILE:-${DATA_DIR}/selfcrm-retail.db}")"

  [[ -f "${PROJECT_DIR}/docker-compose.yml" ]] || {
    echo "Нет ${PROJECT_DIR}/docker-compose.yml" >&2
    exit 1
  }
  [[ -d "${DATA_DIR}" ]] || {
    echo "Нет каталога данных ${DATA_DIR}" >&2
    exit 1
  }

  APP_UID="${SELCRM_UID:-$(stat -c '%u' "${DATA_DIR}")}"
  APP_GID="${SELCRM_GID:-$(stat -c '%g' "${DATA_DIR}")}"

  export SELCRM_CONFIG_PROJECT_DIR="$PROJECT_DIR"
  export SELCRM_CONFIG_DATA_DIR="$DATA_DIR"
  export SELCRM_CONFIG_UPDATES_DIR="$UPDATES_DIR"
  export SELCRM_CONFIG_BACKUP_DIR="$BACKUP_DIR"
  export SELCRM_CONFIG_DB_FILE="$DB_FILE"
  export SELCRM_CONFIG_CONTAINER_NAME="${SELCRM_CONTAINER_NAME:-selfcrm-retail}"
  export SELCRM_CONFIG_IMAGE_REPOSITORY="${SELCRM_IMAGE_REPO:-ghcr.io/doc9830/selfcrm_retail}"
  export SELCRM_CONFIG_MANIFEST_URL="${SELCRM_MANIFEST_URL:-https://github.com/doc9830/SelfCRM_Retail/releases/latest/download/update.json}"
  export SELCRM_CONFIG_SIGNATURE_URL="${SELCRM_MANIFEST_SIGNATURE_URL:-https://github.com/doc9830/SelfCRM_Retail/releases/latest/download/update.json.sig}"
  export SELCRM_CONFIG_HEALTH_URL="${SELCRM_HEALTH_URL:-}"
  export SELCRM_CONFIG_HEALTH_INSECURE="${SELCRM_HEALTH_INSECURE:-false}"
  export SELCRM_CONFIG_MIN_FREE_MB="${SELCRM_UPDATE_MIN_FREE_MB:-512}"
  export SELCRM_CONFIG_BACKUP_KEEP="${SELCRM_BACKUP_KEEP:-10}"
  export SELCRM_CONFIG_UID="$APP_UID"
  export SELCRM_CONFIG_GID="$APP_GID"

  python3 - <<'PY'
import json
import os
from pathlib import Path

def env(name: str) -> str:
    return os.environ[name]

config = {
    "project_dir": env("SELCRM_CONFIG_PROJECT_DIR"),
    "compose_file": "docker-compose.yml",
    "container_name": env("SELCRM_CONFIG_CONTAINER_NAME"),
    "image_repository": env("SELCRM_CONFIG_IMAGE_REPOSITORY"),
    "data_dir": env("SELCRM_CONFIG_DATA_DIR"),
    "db_file": env("SELCRM_CONFIG_DB_FILE"),
    "backup_dir": env("SELCRM_CONFIG_BACKUP_DIR"),
    "updates_dir": env("SELCRM_CONFIG_UPDATES_DIR"),
    "manifest_url": env("SELCRM_CONFIG_MANIFEST_URL"),
    "manifest_signature_url": env("SELCRM_CONFIG_SIGNATURE_URL"),
    "public_key": "/etc/selfcrm/release-public.pem",
    "health_url": env("SELCRM_CONFIG_HEALTH_URL"),
    "health_insecure": env("SELCRM_CONFIG_HEALTH_INSECURE").lower() in ("1", "true", "yes"),
    "uid": int(env("SELCRM_CONFIG_UID")),
    "gid": int(env("SELCRM_CONFIG_GID")),
    "min_free_mb": int(env("SELCRM_CONFIG_MIN_FREE_MB")),
    "backup_keep": int(env("SELCRM_CONFIG_BACKUP_KEEP")),
    "state_file": "/var/lib/selfcrm-updater/state.json",
    "log_file": "/var/log/selfcrm-updater.log",
}
Path("/etc/selfcrm/updater.json").write_text(
    json.dumps(config, ensure_ascii=False, indent=2) + "\n", encoding="utf-8"
)
PY
  chmod 0600 /etc/selfcrm/updater.json
  echo "Создан /etc/selfcrm/updater.json для ${PROJECT_DIR} (UID ${APP_UID}, GID ${APP_GID})."
elif [[ ! -f /etc/selfcrm/updater.json ]]; then
  install -m 0600 "${HERE}/config.example.json" /etc/selfcrm/updater.json
  echo "Создан /etc/selfcrm/updater.json — отредактируйте пути и репозиторий."
else
  echo "Конфигурация /etc/selfcrm/updater.json уже существует, не трогаю."
fi

if [[ -f "${HERE}/release-public.pem" ]]; then
  install -m 0644 "${HERE}/release-public.pem" /etc/selfcrm/release-public.pem
else
  echo "Внимание: рядом нет release-public.pem — положите открытый ключ в /etc/selfcrm/release-public.pem." >&2
fi

install -m 0644 "${HERE}/selfcrm-update.service" /etc/systemd/system/selfcrm-update.service
install -m 0644 "${HERE}/selfcrm-update.timer" /etc/systemd/system/selfcrm-update.timer

systemctl daemon-reload
systemctl enable --now selfcrm-update.timer

echo
echo "Готово. Проверьте:"
echo "  systemctl status selfcrm-update.timer"
echo "  systemctl start selfcrm-update.service   # один ручной запуск"
echo "  journalctl -u selfcrm-update.service -n 50 --no-pager"
