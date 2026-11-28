# Обновления SelfCRM Retail

## Почему не «скачать файлы из GitHub»

Контейнер работает от непривилегированного пользователя с `read_only: true`.
Серверный код нельзя заменить на лету: Node уже загрузил модули, клиент и API
должны быть одной версии, а миграции базы нужно применять до старта нового
кода. Поэтому обновление — это новый неизменяемый Docker-образ, а не набор
файлов.

Приложению также нельзя давать Docker-сокет: доступ к нему равносилен root на
хосте. Кнопка в интерфейсе лишь просит отдельный updater, который работает на
хосте под systemd.

```
GitHub tag ──► Actions: тесты, образ в GHCR, подпись update.json
                                      │
                              GitHub Release
                                      │
сервер: timer ──► update.py ──► проверка подписи и digest
                                      │
                         backup → pull → stop → migrate → start
                                      │
                              healthcheck / откат
```

## Что подписывается

Релизный workflow создаёт `update.json`:

```json
{
  "version": "1.2.0",
  "schemaVersion": 11,
  "minVersion": "1.0.0",
  "publishedAt": "2026-11-28T12:00:00Z",
  "image": "ghcr.io/doc9830/selfcrm_retail@sha256:…",
  "digest": "sha256:…",
  "releaseUrl": "https://github.com/doc9830/SelfCRM_Retail/releases/tag/v1.2.0",
  "notes": "Что изменилось"
}
```

`update.json.sig` — подпись SHA-256 ключом RSA. Открытый ключ лежит в
`deploy/updater/release-public.pem`, закрытый — только в секрете GitHub
`UPDATE_SIGNING_KEY`. Updater проверяет подпись через `openssl` и требует,
чтобы `image` совпадал с `image_repository@digest`. Скачать другой образ или
подменить версию без закрытого ключа нельзя.

Приватный ключ не хранится в репозитории и не попадает в образ. При ротации:
сгенерируйте новую пару, замените `release-public.pem` в репозитории и
`/etc/selfcrm/release-public.pem` на сервере, обновите секрет
`UPDATE_SIGNING_KEY`.

## Новая установка

Для новой установки ничего настраивать вручную не нужно: `install.sh` из
релиза ставит приложение и updater одним запуском:

```bash
sudo ./install.sh
```

Он создаёт `/opt/selfcrm`, отдельного пользователя `selfcrm`, генерирует
`/etc/selfcrm/updater.json`, включает `SELCRM_ALLOW_UPDATES=1` и запускает
systemd-таймер. Кнопка обновления доступна сразу.

## Первый переход на образ из GHCR

Версия 1.1.0 и более ранние не умеют обновляться кнопкой. Один раз нужно
вручную перейти на 1.2.0; дальше обновления идут из интерфейса.

Перед работами сделайте копию базы и `.env`. На сервере:

```bash
cd /path/to/selfcrm-retail
cp -a .env .env.before-updater
mkdir -p updates
sudo chown -R "$(id -u):$(id -g)" data updates
```

Скачайте релизный `docker-compose.yml` из репозитория (в нём уже есть
`read_only`, `cap_drop`, `no-new-privileges` и монтирование `updates`).
В `.env` добавьте:

```dotenv
SELCRM_IMAGE=ghcr.io/doc9830/selfcrm_retail:v1.2.0
SELCRM_ALLOW_UPDATES=0
```

Проверьте, что пакет GHCR публичный (иначе `docker pull` потребует токен):

```bash
docker pull ghcr.io/doc9830/selfcrm_retail:v1.2.0
```

Если GitHub отвечает `denied`, откройте в GitHub **Packages → selfcrm_retail →
Package settings → Change visibility → Public**. Для приватного пакета
понадобится `docker login ghcr.io` на сервере.

Запустите новый образ:

```bash
docker compose pull app
docker compose up -d --no-build --force-recreate app
curl -k https://127.0.0.1:1312/api/health
```

Проверьте вход, продажи, остатки и печать. После этого установите updater.

## Установка host-updater

Для уже установленного вручную приложения updater можно поставить с
автоматической генерацией конфигурации:

```bash
cd /path/to/selfcrm-retail
sudo SELCRM_PROJECT_DIR="$PWD" \
  SELCRM_UID="$(id -u)" \
  SELCRM_GID="$(id -g)" \
  ./deploy/updater/install.sh
```

UID/GID должны совпадать с владельцем `data` и `updates`. Скрипт создаст
`/etc/selfcrm/updater.json` сам.

Если конфигурацию нужно задать вручную:

```bash
sudo ./deploy/updater/install.sh
sudoedit /etc/selfcrm/updater.json
```

В конфигурации укажите реальные пути:

```json
{
  "project_dir": "/path/to/selfcrm-retail",
  "data_dir": "/path/to/selfcrm-retail/data",
  "db_file": "/path/to/selfcrm-retail/data/selfcrm-retail.db",
  "backup_dir": "/path/to/selfcrm-retail/data/backups",
  "updates_dir": "/path/to/selfcrm-retail/updates",
  "image_repository": "ghcr.io/doc9830/selfcrm_retail",
  "uid": 1000,
  "gid": 1000
}
```

Остальные поля можно оставить из примера. `uid`/`gid` должны совпадать с
владельцем `data` и `updates`. Конфигурация должна быть root-only: скрипт
откажется работать, если файл доступен на запись группе или другим.

Проверьте один ручной запуск:

```bash
sudo systemctl start selfcrm-update.service
sudo journalctl -u selfcrm-update.service -n 50 --no-pager
```

Без запроса updater просто завершится. Затем включите кнопку:

```dotenv
SELCRM_ALLOW_UPDATES=1
```

```bash
docker compose up -d --force-recreate app
```

В **Настройки → Обновления** нажмите «Проверить обновления». Запрос появится в
`updates/request/`, timer запускает updater в течение 30 секунд, результат
появится в интерфейсе.

## Что проверяет updater перед установкой

* подпись `update.json` и соответствие образа digest;
* что версия не старше установленной (откат вниз запрещён);
* что `minVersion` не выше текущей;
* что схема базы не новее образа;
* отсутствие открытых кассовых смен;
* отсутствие чеков ККТ в статусе `queued`/`retry`;
* свободное место не меньше `min_free_mb`;
* что контейнер запущен и его образ можно определить.

При ошибке до остановки контейнера приложение продолжает работать. При ошибке
после остановки updater восстанавливает ZIP-копию и запускает прежний образ.
После успешного healthcheck откат автоматически не выполняется: иначе можно
потерять продажи, сделанные после обновления.

## Ручной откат

Автоматический откат — только при неудачном запуске. Если новая версия
запустилась, но вы хотите вернуться, сначала остановите приложение и
восстановите копию, снятую updater:

```bash
docker compose stop app
docker run --rm --network none --read-only \
  --user 1000:1000 \
  -v "$PWD/data:/data" \
  -e SELCRM_DATA_DIR=/data \
  ghcr.io/doc9830/selfcrm_retail:v1.2.0 \
  node server-dist/server/update-cli.js restore-backup /data/backups/имя-архива.zip
```

Затем верните `SELCRM_IMAGE` в `.env` на прежний тег и выполните
`docker compose up -d --force-recreate app`. Помните: восстановление базы
отменяет всё, что было записано после снятия копии.

## Служебные команды образа

```bash
node server-dist/server/update-cli.js preflight
node server-dist/server/update-cli.js backup
node server-dist/server/update-cli.js migrate
node server-dist/server/update-cli.js schema
```

В Docker их удобно запускать так:

```bash
docker compose run --rm --no-deps app node server-dist/server/update-cli.js preflight
```

`preflight` не меняет базу; `migrate` применяет схему; `backup` снимает
ZIP-копию без остановки приложения.

## Ограничения

* Обновление требует короткого простоя (обычно 10–60 секунд).
* Нужен публичный GHCR-пакет или `docker login` на сервере.
* Подпись защищает манифест, но не заменяет firewall: порт приложения и
  Docker API не должны быть открыты наружу.
* Если сервер выключился посреди обновления, проверьте
  `updates/status/status.json`, `docker compose ps` и последнюю копию в
  `data/backups`; повторный запуск updater безопасен, он снова проверит базу.

## Выпуск новой версии

1. Обновите `APP_VERSION` (и `SCHEMA_VERSION`, если менялась схема) в
   `shared/version.ts`, версию в `package.json` и `CHANGELOG`, если он ведётся.
2. Создайте аннотированный тег — его текст попадёт в поле `notes` манифеста
   и будет показан в интерфейсе:

   ```bash
   git tag -a v1.2.1 -m "Что изменилось в этом выпуске"
   git push origin main v1.2.1
   ```

3. Workflow соберёт образ, опубликует его в GHCR, сформирует `update.json`
   с фактическим `SCHEMA_VERSION`, подпишет манифест и создаст GitHub Release.
4. Проверьте, что новый пакет GHCR остался публичным. Если нет — измените
   видимость в настройках пакета, иначе `docker pull` на сервере не сработает.

