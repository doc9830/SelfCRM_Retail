#!/usr/bin/env bash
# Установка host-updater на сервер с Docker Compose.
# Запускать от root: sudo ./deploy/updater/install.sh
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
install -d -m 0750 /var/log

if [[ ! -f /etc/selfcrm/updater.json ]]; then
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
echo
echo "Перед первым обновлением:"
echo "  1) отредактируйте /etc/selfcrm/updater.json;"
echo "  2) убедитесь, что каталог updates принадлежит UID из конфигурации;"
echo "  3) включите SELCRM_ALLOW_UPDATES=1 в .env рядом с docker-compose.yml;"
echo "  4) перезапустите контейнер: docker compose up -d --force-recreate."
