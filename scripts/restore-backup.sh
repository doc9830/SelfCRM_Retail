#!/usr/bin/env bash
# Восстановление базы SelfCRM Retail из ZIP, который отдаёт кнопка
# «Скачать резервную копию» или автоматический планировщик.
#
# Использование:
#   scripts/restore-backup.sh ./data/backups/selfcrm-retail-backup-....zip
#
# Скрипт останавливает контейнер app, сохраняет текущую базу рядом с данными
# и запускает контейнер обратно. Запускайте его из каталога с docker-compose.yml.
set -euo pipefail

ARCHIVE="${1:-}"
if [[ -z "$ARCHIVE" ]]; then
  echo "Укажите ZIP-архив резервной копии: $0 <backup.zip>" >&2
  exit 2
fi
if [[ ! -f "$ARCHIVE" ]]; then
  echo "Архив не найден: $ARCHIVE" >&2
  exit 2
fi

DATA_DIR="${SELCRM_DATA_DIR:-./data}"
DB_FILE="${SELCRM_DB_FILE:-$DATA_DIR/selfcrm-retail.db}"
WORK_DIR="$(mktemp -d)"
trap 'rm -rf "$WORK_DIR"' EXIT

command -v unzip >/dev/null 2>&1 || {
  echo "Нужен unzip: установите его (apt install unzip) и повторите." >&2
  exit 2
}

unzip -q "$ARCHIVE" -d "$WORK_DIR"
SNAPSHOT="$(find "$WORK_DIR" -maxdepth 1 -type f -name '*.db' -print -quit)"
if [[ -z "$SNAPSHOT" ]]; then
  echo "В архиве нет файла базы .db" >&2
  exit 2
fi

# Проверка целостности до остановки приложения: битый архив не должен
# заменить рабочую базу. node:sqlite есть в том же Node, что и приложение.
if command -v node >/dev/null 2>&1; then
  node -e '
    const { DatabaseSync } = require("node:sqlite");
    const db = new DatabaseSync(process.argv[1], { readOnly: true });
    const row = db.prepare("PRAGMA integrity_check").get();
    const result = row ? Object.values(row)[0] : "no result";
    db.close();
    if (result !== "ok") {
      console.error("Проверка базы не пройдена: " + result);
      process.exit(1);
    }
  ' "$SNAPSHOT" || {
    echo "Архив повреждён или не является базой SQLite." >&2
    exit 2
  }
else
  echo "Node не найден — пропускаю проверку integrity_check." >&2
fi

STAMP="$(date +%Y%m%d-%H%M%S)"
mkdir -p "$DATA_DIR/restore-backups"
if [[ -f "$DB_FILE" ]]; then
  cp "$DB_FILE" "$DATA_DIR/restore-backups/selfcrm-retail-before-restore-$STAMP.db"
  echo "Текущая база сохранена: $DATA_DIR/restore-backups/selfcrm-retail-before-restore-$STAMP.db"
fi

STOPPED=""
if command -v docker >/dev/null 2>&1 && docker compose ps -q app >/dev/null 2>&1; then
  if [[ -n "$(docker compose ps -q app 2>/dev/null || true)" ]]; then
    docker compose stop app
    STOPPED="1"
  fi
fi

mkdir -p "$(dirname "$DB_FILE")"
cp "$SNAPSHOT" "$DB_FILE"
# WAL и SHM относятся к прежней базе: после замены файла они не нужны и
# могут помешать SQLite открыть восстановленную копию.
rm -f "$DB_FILE-wal" "$DB_FILE-shm"

if [[ -n "$STOPPED" ]]; then
  docker compose start app
  echo "Контейнер app запущен с восстановленной базой."
else
  echo "База восстановлена. Если приложение запущено без Docker, перезапустите его вручную."
fi
