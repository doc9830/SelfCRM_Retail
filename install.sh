#!/usr/bin/env bash
# Установка SelfCRM Retail «одним пакетом»: приложение + host-updater.
#
#   sudo ./install.sh
#
# Скрипт ставит приложение в /opt/selfcrm, создаёт отдельного системного
# пользователя, запускает hardened-контейнер и сразу устанавливает updater,
# чтобы обновления были доступны из интерфейса.
set -euo pipefail

SOURCE_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
INSTALL_DIR="${SELCRM_INSTALL_DIR:-/opt/selfcrm}"
PORT="${SELCRM_PORT:-3000}"
TZ_VALUE="${SELCRM_TZ:-Europe/Moscow}"
IMAGE_REPO="${SELCRM_IMAGE_REPO:-ghcr.io/doc9830/selfcrm_retail}"
ENABLE_UPDATES=1
FORCE=0

usage() {
  cat <<'EOF'
Использование: sudo ./install.sh [параметры]

  --dir PATH       каталог установки (по умолчанию /opt/selfcrm)
  --port PORT      внешний HTTP-порт (по умолчанию 3000)
  --no-updates     не устанавливать host-updater
  --force          перезаписать .env и файлы существующей установки
  -h, --help       эта справка

Переменные окружения:
  SELCRM_INSTALL_DIR, SELCRM_PORT, SELCRM_TZ, SELCRM_IMAGE,
  SELCRM_IMAGE_REPO, SELCRM_UID, SELCRM_GID
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --dir)
      INSTALL_DIR="${2:?--dir требует путь}"
      shift 2
      ;;
    --port)
      PORT="${2:?--port требует число}"
      shift 2
      ;;
    --no-updates)
      ENABLE_UPDATES=0
      shift
      ;;
    --force)
      FORCE=1
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "Неизвестный параметр: $1" >&2
      usage >&2
      exit 1
      ;;
  esac
done

if [[ ${EUID} -ne 0 ]]; then
  echo "Запустите от root: sudo $0" >&2
  exit 1
fi

[[ -f "${SOURCE_DIR}/docker-compose.yml" ]] || {
  echo "Рядом с install.sh нет docker-compose.yml. Распакуйте архив релиза целиком." >&2
  exit 1
}
[[ -f "${SOURCE_DIR}/deploy/updater/install.sh" ]] || {
  echo "В архиве нет deploy/updater. Скачайте полный релиз." >&2
  exit 1
}

command -v docker >/dev/null || { echo "Нужен Docker." >&2; exit 1; }
docker compose version >/dev/null || { echo "Нужен Docker Compose v2." >&2; exit 1; }
command -v python3 >/dev/null || { echo "Нужен python3." >&2; exit 1; }
command -v openssl >/dev/null || { echo "Нужен openssl." >&2; exit 1; }
command -v systemctl >/dev/null || { echo "Нужен systemd." >&2; exit 1; }

if [[ -f "${INSTALL_DIR}/.env" ]]; then
  if [[ "$FORCE" != "1" ]]; then
    echo "Установка уже существует: ${INSTALL_DIR}/.env" >&2
    echo "Обновляйте её через Настройки → Обновления, а не повторным install.sh." >&2
    echo "Перезаписать конфигурацию: sudo ./install.sh --force" >&2
    exit 1
  fi
  cp -a "${INSTALL_DIR}/.env" "${INSTALL_DIR}/.env.bak.$(date -u +%Y%m%d%H%M%S)"
  echo "Старый .env сохранён рядом."
fi

APP_VERSION="$(sed -n "s/.*APP_VERSION = '\([^']*\)'.*/\1/p" "${SOURCE_DIR}/shared/version.ts")"
[[ -n "$APP_VERSION" ]] || { echo "Не удалось определить версию приложения." >&2; exit 1; }
IMAGE="${SELCRM_IMAGE:-${IMAGE_REPO}:v${APP_VERSION}}"

if [[ -n "${SELCRM_UID:-}" ]]; then
  APP_UID="$SELCRM_UID"
  APP_GID="${SELCRM_GID:-$SELCRM_UID}"
else
  if ! id -u selfcrm >/dev/null 2>&1; then
    useradd --system --user-group --no-create-home \
      --home-dir "$INSTALL_DIR" --shell /usr/sbin/nologin selfcrm
  fi
  APP_UID="$(id -u selfcrm)"
  APP_GID="$(id -g selfcrm)"
fi

[[ "$APP_UID" =~ ^[0-9]+$ && "$APP_GID" =~ ^[0-9]+$ ]] || {
  echo "UID/GID должны быть числами." >&2
  exit 1
}
[[ "$PORT" =~ ^[0-9]+$ ]] && (( PORT > 0 && PORT < 65536 )) || {
  echo "PORT должен быть числом от 1 до 65535." >&2
  exit 1
}
[[ "$APP_UID" != "0" ]] || { echo "Приложение не должно работать от root." >&2; exit 1; }

echo "Установка SelfCRM Retail ${APP_VERSION} в ${INSTALL_DIR}"

# Корневые файлы не должны быть доступны на запись пользователю приложения:
# updater запускается от root и использует этот compose-файл.
install -d -m 0755 -o root -g root "$INSTALL_DIR"
install -m 0644 "${SOURCE_DIR}/docker-compose.yml" "${INSTALL_DIR}/docker-compose.yml"
install -d -m 0755 -o root -g root "${INSTALL_DIR}/deploy/updater"
install -m 0755 "${SOURCE_DIR}/deploy/updater/update.py" "${INSTALL_DIR}/deploy/updater/update.py"
install -m 0755 "${SOURCE_DIR}/deploy/updater/install.sh" "${INSTALL_DIR}/deploy/updater/install.sh"
install -m 0755 "${SOURCE_DIR}/deploy/certbot-deploy-hook.sh" "${INSTALL_DIR}/deploy/certbot-deploy-hook.sh"
for file in config.example.json release-public.pem selfcrm-update.service selfcrm-update.timer; do
  install -m 0644 "${SOURCE_DIR}/deploy/updater/${file}" "${INSTALL_DIR}/deploy/updater/${file}"
done

install -d -m 0750 -o "$APP_UID" -g "$APP_GID" "${INSTALL_DIR}/data"
install -d -m 0755 -o root -g root "${INSTALL_DIR}/updates"
install -d -m 0700 -o "$APP_UID" -g "$APP_GID" "${INSTALL_DIR}/updates/request"
install -d -m 0755 -o root -g root "${INSTALL_DIR}/updates/status"
install -d -m 0700 -o "$APP_UID" -g "$APP_GID" "${INSTALL_DIR}/certs"
# При --force владелец данных мог остаться от прежнего UID.
chown -R "$APP_UID:$APP_GID" "${INSTALL_DIR}/data"
chown -R "$APP_UID:$APP_GID" "${INSTALL_DIR}/certs"
chown "$APP_UID:$APP_GID" "${INSTALL_DIR}/updates/request"

umask 027
cat > "${INSTALL_DIR}/.env" <<EOF
# Сгенерировано install.sh $(date -u +%Y-%m-%dT%H:%M:%SZ)
PORT=${PORT}
TZ=${TZ_VALUE}

SELCRM_UID=${APP_UID}
SELCRM_GID=${APP_GID}
SELCRM_IMAGE=${IMAGE}
SELCRM_ALLOW_UPDATES=${ENABLE_UPDATES}
SELCRM_UPDATE_MIN_FREE_MB=512

SELCRM_SECURE_COOKIE=0
SELCRM_BACKUP_INTERVAL_HOURS=24
SELCRM_BACKUP_KEEP=7
EOF
chown root:root "${INSTALL_DIR}/.env"
chmod 0640 "${INSTALL_DIR}/.env"

cd "$INSTALL_DIR"
echo "Загрузка образа ${IMAGE}"
docker compose pull app
echo "Запуск приложения"
docker compose up -d --no-build --force-recreate app

health=""
for _ in $(seq 1 60); do
  health="$(docker inspect selfcrm-retail --format '{{if .State.Health}}{{.State.Health.Status}}{{else}}{{.State.Status}}{{end}}' 2>/dev/null || true)"
  [[ "$health" == "healthy" ]] && break
  sleep 2
done

if [[ "$health" != "healthy" ]]; then
  echo "Контейнер не прошёл healthcheck (${health:-нет контейнера})." >&2
  docker compose logs --tail 80 app >&2 || true
  exit 1
fi

if [[ "$ENABLE_UPDATES" == "1" ]]; then
  echo "Установка host-updater"
  SELCRM_PROJECT_DIR="$INSTALL_DIR" \
  SELCRM_UID="$APP_UID" \
  SELCRM_GID="$APP_GID" \
  SELCRM_IMAGE_REPO="$IMAGE_REPO" \
  SELCRM_HEALTH_URL="http://127.0.0.1:${PORT}/api/health" \
    "${INSTALL_DIR}/deploy/updater/install.sh"
fi

IP_ADDRESS="$(hostname -I 2>/dev/null | awk '{print $1}')"
echo
echo "SelfCRM Retail установлен."
echo "Откройте: http://${IP_ADDRESS:-127.0.0.1}:${PORT}/"
echo "Каталог:  ${INSTALL_DIR}"
if [[ "$ENABLE_UPDATES" == "1" ]]; then
  echo "Обновления: включены (Настройки → Обновления)."
else
  echo "Обновления: выключены (--no-updates)."
fi
echo
echo "При первом входе мастер попросит код установки. Посмотреть его:"
echo "  cd ${INSTALL_DIR} && sudo docker compose logs app | grep -i 'код\\|setup'"
echo
echo "Данные и резервные копии: ${INSTALL_DIR}/data"
