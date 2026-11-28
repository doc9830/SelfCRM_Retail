#!/usr/bin/env bash
# Certbot deploy-hook: копирует обновлённый сертификат в ./certs и
# перезапускает приложение. Запускается от root (certbot renew).
#
# Установка:
#   sudo install -m 0755 deploy/certbot-deploy-hook.sh \
#     /etc/letsencrypt/renewal-hooks/deploy/selfcrm-certs.sh
#
# Переменные окружения:
#   SELCRM_PROJECT_DIR — каталог с docker-compose.yml (по умолчанию
#                        /opt/selfcrm/app)
#   RENEWED_LINEAGE     — каталог обновлённого сертификата (ставит certbot)
set -euo pipefail

PROJECT_DIR="${SELCRM_PROJECT_DIR:-/opt/selfcrm/app}"
LINEAGE="${RENEWED_LINEAGE:-}"

if [[ -z "$LINEAGE" || ! -r "$LINEAGE/fullchain.pem" || ! -r "$LINEAGE/privkey.pem" ]]; then
  echo "certbot не передал RENEWED_LINEAGE или файлы недоступны" >&2
  exit 1
fi

OWNER="$(stat -c '%u:%g' "$PROJECT_DIR/data")"
install -d -m 0750 -o "${OWNER%%:*}" -g "${OWNER##*:}" "$PROJECT_DIR/certs"
install -m 0644 -o "${OWNER%%:*}" -g "${OWNER##*:}" \
  "$LINEAGE/fullchain.pem" "$PROJECT_DIR/certs/fullchain.pem"
install -m 0600 -o "${OWNER%%:*}" -g "${OWNER##*:}" \
  "$LINEAGE/privkey.pem" "$PROJECT_DIR/certs/privkey.pem"

cd "$PROJECT_DIR"
docker compose restart app
echo "Сертификат обновлён и приложение перезапущено: $PROJECT_DIR"
