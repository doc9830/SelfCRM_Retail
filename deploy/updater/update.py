#!/usr/bin/env python3
"""SelfCRM Retail — host-updater.

Запускается systemd от root на сервере, где работает Docker. Приложение
кладёт в updates/request/*.json просьбу «проверь» или «обнови», а этот скрипт:

1) скачивает подписанный update.json из GitHub Releases;
2) проверяет подпись открытым ключом и digest образа;
3) проверяет базу, свободное место и отсутствие открытых смен;
4) снимает резервную копию, тянет образ, останавливает контейнер;
5) применяет миграции новым образом, запускает его и ждёт healthcheck;
6) при ошибке возвращает прежний образ и базу.

Приложение никогда не получает Docker-сокет и не может передать произвольную
команду: в запросе есть только action и version. Всё остальное берётся из
конфигурации root и подписанного манифеста.
"""

from __future__ import annotations

import fcntl
import json
import logging
import os
import re
import shutil
import sqlite3
import ssl
import subprocess
import sys
import tempfile
import time
import urllib.request
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

CONFIG_PATH = os.environ.get("SELCRM_UPDATER_CONFIG", "/etc/selfcrm/updater.json")
VERSION_RE = re.compile(r"^\d{1,4}\.\d{1,4}\.\d{1,4}$")
DIGEST_RE = re.compile(r"^sha256:[0-9a-f]{64}$")
REPO_RE = re.compile(r"^[a-z0-9][a-z0-9._/-]*$")
MAX_MANIFEST = 256 * 1024
MAX_SIGNATURE = 16 * 1024
MAX_REQUEST = 16 * 1024
PHASE_TIMEOUT = 15 * 60

log = logging.getLogger("selfcrm-updater")


class UpdateError(RuntimeError):
    pass


def now() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds").replace("+00:00", "Z")


def read_json(path: Path, limit: int) -> Any:
    data = path.read_bytes()
    if len(data) > limit:
        raise UpdateError(f"Файл слишком большой: {path}")
    return json.loads(data.decode("utf-8"))


def write_json_atomic(path: Path, value: dict[str, Any]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    temporary = path.with_name(f".{path.name}.tmp-{os.getpid()}")
    with open(temporary, "w", encoding="utf-8") as handle:
        json.dump(value, handle, ensure_ascii=False, indent=2)
        handle.write("\n")
    os.chmod(temporary, 0o644)
    os.replace(temporary, path)


def parse_version(value: str) -> tuple[int, int, int]:
    if not isinstance(value, str) or not VERSION_RE.fullmatch(value):
        raise UpdateError(f"Некорректная версия: {value!r}")
    major, minor, patch = (int(part) for part in value.split("."))
    return major, minor, patch


def version_string(value: tuple[int, int, int]) -> str:
    return ".".join(str(part) for part in value)


def load_config(path: Path) -> dict[str, Any]:
    config = read_json(path, 64 * 1024)
    if not isinstance(config, dict):
        raise UpdateError("Конфигурация updater должна быть JSON-объектом")
    required = [
        "project_dir",
        "image_repository",
        "data_dir",
        "updates_dir",
        "manifest_url",
        "public_key",
    ]
    for key in required:
        if not isinstance(config.get(key), str) or not config[key]:
            raise UpdateError(f"В конфигурации не задано поле {key}")
    repo = config["image_repository"]
    if not REPO_RE.fullmatch(repo) or "@" in repo or ":" in repo:
        raise UpdateError("image_repository должен быть именем репозитория без тега и digest")
    config.setdefault("compose_file", "docker-compose.yml")
    config.setdefault("container_name", "selfcrm-retail")
    config.setdefault("backup_dir", str(Path(config["data_dir"]) / "backups"))
    config.setdefault("manifest_signature_url", config["manifest_url"] + ".sig")
    config.setdefault("health_url", "")
    config.setdefault("health_insecure", True)
    config.setdefault("uid", 1000)
    config.setdefault("gid", 1000)
    config.setdefault("min_free_mb", 512)
    config.setdefault("state_file", "/var/lib/selfcrm-updater/state.json")
    config.setdefault("log_file", "/var/log/selfcrm-updater.log")
    config.setdefault("backup_keep", 10)
    config.setdefault("db_file", str(Path(config["data_dir"]) / "selfcrm-retail.db"))
    for key in ("project_dir", "data_dir", "updates_dir", "backup_dir", "db_file", "public_key"):
        config[key] = str(Path(config[key]).expanduser().resolve())
    return config


def configure_logging(config: dict[str, Any]) -> None:
    log_path = Path(config["log_file"])
    log_path.parent.mkdir(parents=True, exist_ok=True)
    formatter = logging.Formatter("%(asctime)s %(levelname)s %(message)s")
    file_handler = logging.FileHandler(log_path, encoding="utf-8")
    file_handler.setFormatter(formatter)
    stream_handler = logging.StreamHandler()
    stream_handler.setFormatter(formatter)
    log.setLevel(logging.INFO)
    log.handlers[:] = [file_handler, stream_handler]


def updates_layout(config: dict[str, Any]) -> tuple[Path, Path, Path]:
    """Создаёт каталоги обмена с правами, пригодными для контейнера.

    updater работает от root с UMask=0077. Без явных chmod/chown каталог
    status/ получился бы 700 и приложение не смогло бы прочитать статус,
    а request/ — root-owned, и приложение не смогло бы положить запрос.
    """
    updates = Path(config["updates_dir"])
    request = updates / "request"
    status = updates / "status"
    for directory, mode in ((updates, 0o755), (request, 0o700), (status, 0o755)):
        directory.mkdir(parents=True, exist_ok=True)
        if os.geteuid() == 0:
            try:
                os.chown(directory, int(config["uid"]), int(config["gid"]))
            except OSError as error:
                log.warning("Не удалось выставить владельца %s: %s", directory, error)
        os.chmod(directory, mode)
    return updates, request, status


def status_path(config: dict[str, Any]) -> Path:
    return updates_layout(config)[2] / "status.json"


def read_status(config: dict[str, Any]) -> dict[str, Any]:
    path = status_path(config)
    try:
        value = read_json(path, 128 * 1024)
        return value if isinstance(value, dict) else {}
    except (OSError, ValueError, json.JSONDecodeError):
        return {}


def write_status(config: dict[str, Any], **changes: Any) -> dict[str, Any]:
    current = read_status(config)
    current.update(changes)
    current.setdefault("currentVersion", current_version(config))
    current.setdefault("schemaVersion", db_schema(config))
    write_json_atomic(status_path(config), current)
    return current


def current_version(config: dict[str, Any]) -> str:
    status = read_status(config)
    value = status.get("currentVersion")
    if isinstance(value, str) and VERSION_RE.fullmatch(value):
        return value
    try:
        output = run(
            [
                "docker",
                "inspect",
                "--format",
                "{{index .Config.Labels \"org.opencontainers.image.version\"}}",
                config["container_name"],
            ],
            timeout=20,
        ).strip()
        return output if VERSION_RE.fullmatch(output) else "0.0.0"
    except Exception:
        return "0.0.0"


def db_schema(config: dict[str, Any]) -> int:
    db_file = Path(config["db_file"])
    if not db_file.exists():
        return 0
    try:
        connection = sqlite3.connect(f"file:{db_file}?mode=ro", uri=True, timeout=5)
        try:
            row = connection.execute("SELECT value FROM meta WHERE key = 'schema_version'").fetchone()
            return int(row[0]) if row else 0
        finally:
            connection.close()
    except (sqlite3.Error, ValueError):
        return 0


def db_busy_reason(config: dict[str, Any]) -> str:
    """Проверяет операции, которые нельзя прерывать перезапуском."""
    db_file = Path(config["db_file"])
    if not db_file.exists():
        return ""
    try:
        connection = sqlite3.connect(f"file:{db_file}?mode=ro", uri=True, timeout=5)
        try:
            for query, message in (
                ("SELECT COUNT(*) FROM cash_shifts WHERE status = 'open'", "открыта кассовая смена"),
                (
                    "SELECT COUNT(*) FROM fiscal_receipts WHERE status IN ('queued', 'retry')",
                    "есть непроведённые чеки ККТ",
                ),
            ):
                try:
                    count = int(connection.execute(query).fetchone()[0])
                except sqlite3.Error:
                    continue
                if count > 0:
                    return f"Обновление отменено: {message} ({count})"
        finally:
            connection.close()
    except sqlite3.Error as error:
        return f"Не удалось проверить базу: {error}"
    return ""


def run(args: list[str], timeout: int = 120, env: dict[str, str] | None = None) -> str:
    log.info("+ %s", " ".join(args))
    completed = subprocess.run(
        args,
        check=False,
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
        text=True,
        timeout=timeout,
        env=env,
    )
    output = completed.stdout or ""
    if output.strip():
        log.info(output.strip())
    if completed.returncode != 0:
        raise UpdateError(f"Команда завершилась с кодом {completed.returncode}: {' '.join(args[:3])}")
    return output


def compose(config: dict[str, Any]) -> list[str]:
    compose_file = Path(config["project_dir"]) / config["compose_file"]
    if not compose_file.is_file():
        raise UpdateError(f"Не найден compose-файл: {compose_file}")
    return [
        "docker",
        "compose",
        "-f",
        str(compose_file),
        "--project-directory",
        config["project_dir"],
    ]


def compose_env(config: dict[str, Any], image: str) -> dict[str, str]:
    env = os.environ.copy()
    env["SELCRM_IMAGE"] = image
    return env


def set_image_env(config: dict[str, Any], image: str) -> None:
    """Сохраняет выбранный образ в .env, чтобы reboot не вернул старую версию.

    Секреты в .env не переписываются: меняется только строка SELCRM_IMAGE.
    """
    path = Path(config["project_dir"]) / ".env"
    lines: list[str] = []
    if path.exists():
        lines = path.read_text(encoding="utf-8").splitlines()
    found = False
    for index, line in enumerate(lines):
        if line.startswith("SELCRM_IMAGE="):
            lines[index] = f"SELCRM_IMAGE={image}"
            found = True
            break
    if not found:
        lines.append(f"SELCRM_IMAGE={image}")
    temporary = path.with_name(f".env.tmp-{os.getpid()}")
    mode = path.stat().st_mode & 0o777 if path.exists() else 0o600
    temporary.write_text("\n".join(lines) + "\n", encoding="utf-8")
    os.chmod(temporary, mode)
    if path.exists():
        # updater работает от root: сохраняем владельца .env, иначе обычный
        # пользователь больше не сможет редактировать файл.
        stat = path.stat()
        os.chown(temporary, stat.st_uid, stat.st_gid)
    os.replace(temporary, path)


def docker_cli(config: dict[str, Any], image: str, command: list[str], timeout: int = 600) -> str:
    """Запускает update-cli в отдельном контейнере без сети и лишних прав."""
    args = [
        "docker",
        "run",
        "--rm",
        "--network",
        "none",
        "--read-only",
        "--cap-drop",
        "ALL",
        "--security-opt",
        "no-new-privileges",
        "--tmpfs",
        "/tmp:size=64m,mode=1777",
        "--user",
        f"{int(config['uid'])}:{int(config['gid'])}",
        "-v",
        f"{config['data_dir']}:/data",
        "-e",
        "SELCRM_DATA_DIR=/data",
        "-e",
        f"SELCRM_BACKUP_DIR=/data/backups",
        "-e",
        f"SELCRM_UPDATE_MIN_FREE_MB={int(config['min_free_mb'])}",
        image,
        "node",
        "server-dist/server/update-cli.js",
        *command,
    ]
    return run(args, timeout=timeout)


def host_path(config: dict[str, Any], path: str) -> Path:
    """Переводит путь внутри контейнера (/data/...) в путь на хосте."""
    value = Path(path)
    try:
        relative = value.relative_to("/data")
    except ValueError:
        return value
    return Path(config["data_dir"]) / relative


def container_path(config: dict[str, Any], path: Path) -> str:
    """Переводит путь на хосте в путь внутри контейнера, где data = /data."""
    try:
        relative = path.relative_to(Path(config["data_dir"]))
    except ValueError:
        return str(path)
    return str(Path("/data") / relative)


def parse_cli_json(output: str) -> dict[str, Any]:
    for line in reversed(output.strip().splitlines()):
        line = line.strip()
        if line.startswith("{"):
            try:
                value = json.loads(line)
                if isinstance(value, dict):
                    return value
            except json.JSONDecodeError:
                continue
    raise UpdateError("update-cli не вернул JSON-результат")


def fetch(url: str, limit: int) -> bytes:
    request = urllib.request.Request(
        url,
        headers={"User-Agent": "SelfCRM-Retail-Updater/1.0", "Accept": "application/octet-stream"},
    )
    with urllib.request.urlopen(request, timeout=45) as response:
        if response.status != 200:
            raise UpdateError(f"HTTP {response.status} при загрузке {url}")
        data = response.read(limit + 1)
    if len(data) > limit:
        raise UpdateError(f"Ответ слишком большой: {url}")
    return data


def verify_signature(config: dict[str, Any], manifest: bytes, signature: bytes) -> None:
    public_key = Path(config["public_key"])
    if not public_key.is_file():
        raise UpdateError(f"Не найден открытый ключ: {public_key}")
    with tempfile.TemporaryDirectory(prefix="selfcrm-verify-") as directory:
        manifest_path = Path(directory) / "update.json"
        signature_path = Path(directory) / "update.json.sig"
        manifest_path.write_bytes(manifest)
        signature_path.write_bytes(signature)
        run(
            [
                "openssl",
                "dgst",
                "-sha256",
                "-verify",
                str(public_key),
                "-signature",
                str(signature_path),
                str(manifest_path),
            ],
            timeout=30,
        )


def validate_manifest(config: dict[str, Any], raw: bytes) -> dict[str, Any]:
    try:
        manifest = json.loads(raw.decode("utf-8"))
    except (UnicodeDecodeError, json.JSONDecodeError) as error:
        raise UpdateError(f"Битый update.json: {error}") from error
    if not isinstance(manifest, dict):
        raise UpdateError("update.json должен быть объектом")
    version = manifest.get("version")
    parse_version(version)
    schema = manifest.get("schemaVersion")
    if not isinstance(schema, int) or not 1 <= schema <= 10000:
        raise UpdateError("В манифесте нет корректного schemaVersion")
    digest = manifest.get("digest")
    if not isinstance(digest, str) or not DIGEST_RE.fullmatch(digest):
        raise UpdateError("В манифесте нет корректного digest")
    image = manifest.get("image")
    expected = f"{config['image_repository']}@{digest}"
    if image != expected:
        raise UpdateError("Образ в манифесте не совпадает с digest или репозиторием")
    minimum = manifest.get("minVersion", "0.0.0")
    parse_version(minimum)
    release_url = manifest.get("releaseUrl", "")
    if release_url and (not isinstance(release_url, str) or not release_url.startswith("https://")):
        raise UpdateError("Некорректная ссылка на релиз")
    notes = manifest.get("notes", "")
    if not isinstance(notes, str) or len(notes) > 4000:
        raise UpdateError("Слишком длинное описание релиза")
    return {
        "version": version,
        "schemaVersion": schema,
        "minVersion": minimum,
        "digest": digest,
        "image": image,
        "releaseUrl": release_url,
        "notes": notes,
        "publishedAt": str(manifest.get("publishedAt", ""))[:40],
    }


def fetch_manifest(config: dict[str, Any]) -> dict[str, Any]:
    write_status(config, phase="checking", message="Проверяем подписанный манифест", error="")
    raw = fetch(config["manifest_url"], MAX_MANIFEST)
    signature = fetch(config["manifest_signature_url"], MAX_SIGNATURE)
    verify_signature(config, raw, signature)
    return validate_manifest(config, raw)


def free_megabytes(path: Path) -> int:
    usage = shutil.disk_usage(path)
    return int(usage.free / (1024 * 1024))


def install(config: dict[str, Any], request: dict[str, Any], manifest: dict[str, Any]) -> None:
    target = manifest["version"]
    current = current_version(config)
    current_tuple = parse_version(current) if VERSION_RE.fullmatch(current) else (0, 0, 0)
    target_tuple = parse_version(target)
    if target_tuple < current_tuple:
        raise UpdateError(f"Откат на {target} запрещён: установлена {current}")
    if target_tuple == current_tuple:
        write_status(
            config,
            phase="idle",
            currentVersion=current,
            targetVersion=None,
            available=None,
            message=f"Версия {current} уже установлена",
            progress=None,
            finishedAt=now(),
            lastRequest=request,
        )
        return
    if parse_version(manifest["minVersion"]) > current_tuple:
        raise UpdateError(
            f"Для версии {target} нужна как минимум {manifest['minVersion']}, установлена {current}. "
            "Обновитесь сначала на промежуточную версию."
        )
    if db_schema(config) > manifest["schemaVersion"]:
        raise UpdateError(
            "База создана более новой версией приложения, чем предлагаемый образ. "
            "Обновление отменено, чтобы не повредить данные."
        )
    reason = db_busy_reason(config)
    if reason:
        raise UpdateError(reason)
    if free_megabytes(Path(config["project_dir"])) < int(config["min_free_mb"]):
        raise UpdateError("Недостаточно свободного места для скачивания образа и резервной копии")

    previous_image = run(
        ["docker", "inspect", "--format", "{{.Config.Image}}", config["container_name"]],
        timeout=20,
    ).strip()
    if not previous_image:
        raise UpdateError("Не удалось определить образ работающего контейнера")

    write_status(
        config,
        phase="backing_up",
        currentVersion=current,
        targetVersion=target,
        progress=10,
        startedAt=now(),
        message="Снимаем резервную копию базы",
        error="",
        lastRequest=request,
    )
    backup_output = docker_cli(config, previous_image, ["backup"], timeout=600)
    backup = parse_cli_json(backup_output)
    backup_path = host_path(config, str(backup.get("path", "")))
    if not backup_path.is_file():
        raise UpdateError("Резервная копия не создана — обновление остановлено")

    write_status(config, phase="downloading", progress=25, message="Скачиваем новый образ")
    run(["docker", "pull", manifest["image"]], timeout=1800)

    # Сначала останавливаем старую версию и только потом мигрируем базу:
    # старый код не должен работать со схемой, которую он не понимает.
    write_status(config, phase="stopping", progress=45, message="Останавливаем кассу")
    env = compose_env(config, previous_image)
    run([*compose(config), "stop", "app"], timeout=120, env=env)

    try:
        write_status(config, phase="migrating", progress=55, message="Применяем миграции базы")
        migrate_output = docker_cli(config, manifest["image"], ["migrate"], timeout=900)
        migration = parse_cli_json(migrate_output)
        if int(migration.get("after", 0)) != int(manifest["schemaVersion"]):
            raise UpdateError(
                f"Схема после миграции {migration.get('after')}, ожидалась {manifest['schemaVersion']}"
            )

        write_status(config, phase="starting", progress=75, message="Запускаем новую версию")
        set_image_env(config, manifest["image"])
        run(
            [*compose(config), "up", "-d", "--no-build", "--force-recreate", "app"],
            timeout=300,
            env=compose_env(config, manifest["image"]),
        )
        wait_health(config)
    except Exception as error:
        log.exception("Не удалось запустить новую версию: %s", error)
        write_status(
            config,
            phase="rolled_back",
            progress=85,
            message="Новая версия не прошла healthcheck, возвращаем прежнюю",
            error=str(error),
        )
        try:
            # Под live-приложением нельзя заменять файл базы: сначала
            # останавливаем контейнер, затем восстанавливаем копию.
            run([*compose(config), "stop", "app"], timeout=120, env=compose_env(config, manifest["image"]))
            docker_cli(
                config,
                previous_image,
                ["restore-backup", container_path(config, backup_path)],
                timeout=600,
            )
            set_image_env(config, previous_image)
            run(
                [*compose(config), "up", "-d", "--no-build", "--force-recreate", "app"],
                timeout=300,
                env=compose_env(config, previous_image),
            )
            wait_health(config)
        except Exception as rollback_error:
            log.exception("Откат не удался: %s", rollback_error)
            write_status(
                config,
                phase="failed",
                progress=None,
                message="Откат не удался. Нужно ручное вмешательство.",
                error=f"{rollback_error}",
                finishedAt=now(),
            )
            raise UpdateError("Откат не удался — проверьте контейнер и базу вручную") from rollback_error
        write_status(
            config,
            phase="rolled_back",
            currentVersion=current,
            schemaVersion=db_schema(config),
            targetVersion=None,
            progress=None,
            message=f"Обновление до {target} отменено, работает {current}",
            finishedAt=now(),
            available=None,
        )
        return

    write_status(
        config,
        phase="done",
        currentVersion=target,
        schemaVersion=manifest["schemaVersion"],
        targetVersion=None,
        available=None,
        progress=100,
        message=f"Версия {target} установлена",
        error="",
        finishedAt=now(),
    )
    log.info("Обновление до %s завершено", target)


def wait_health(config: dict[str, Any]) -> None:
    deadline = time.monotonic() + 120
    last = ""
    while time.monotonic() < deadline:
        try:
            output = run(
                [
                    "docker",
                    "inspect",
                    "--format",
                    "{{if .State.Health}}{{.State.Health.Status}}{{else}}{{.State.Status}}{{end}}",
                    config["container_name"],
                ],
                timeout=15,
            ).strip()
            last = output
            if output == "healthy":
                return
            if output in ("unhealthy", "exited", "dead"):
                raise UpdateError(f"Контейнер в состоянии {output}")
        except (UpdateError, subprocess.TimeoutExpired):
            pass
        url = config.get("health_url")
        if url:
            try:
                context = ssl._create_unverified_context() if config.get("health_insecure") else None
                with urllib.request.urlopen(url, timeout=5, context=context) as response:
                    if response.status == 200:
                        return
            except Exception:
                pass
        time.sleep(3)
    raise UpdateError(f"Healthcheck не прошёл за 120 секунд (последнее состояние: {last or 'нет'})")


def process_request(config: dict[str, Any], request: dict[str, Any]) -> None:
    action = request.get("action")
    if action not in ("check", "update"):
        raise UpdateError("Неизвестное действие в запросе")
    requested = request.get("version", "")
    if requested and (not isinstance(requested, str) or not VERSION_RE.fullmatch(requested)):
        raise UpdateError("Некорректная версия в запросе")
    manifest = fetch_manifest(config)
    installed = current_version(config)
    newer = manifest["version"] != installed
    write_status(
        config,
        phase="available" if newer else "idle",
        checkedAt=now(),
        available=(
            {
                "version": manifest["version"],
                "publishedAt": manifest["publishedAt"],
                "minVersion": manifest["minVersion"],
                "notes": manifest["notes"],
                "releaseUrl": manifest["releaseUrl"],
            }
            if newer
            else None
        ),
        message=f"Доступна версия {manifest['version']}" if newer else "Обновлений нет",
        error="",
        lastRequest=request,
    )
    if action == "check":
        return
    if requested and requested != manifest["version"]:
        raise UpdateError(
            f"Запрошена версия {requested}, а последняя опубликованная — {manifest['version']}. "
            "Обновите страницу и повторите."
        )
    install(config, request, manifest)


def take_request(config: dict[str, Any]) -> dict[str, Any] | None:
    _updates, directory, _status = updates_layout(config)
    files = sorted(directory.glob("*.json"), key=lambda item: item.stat().st_mtime)
    if not files:
        return None
    # Один запуск обрабатывает один запрос; остальные удаляем, чтобы после
    # обновления не выполнить устаревшую просьбу повторно.
    chosen = files[-1]
    request = read_json(chosen, MAX_REQUEST)
    for item in files:
        try:
            item.unlink()
        except OSError:
            log.warning("Не удалось удалить запрос %s", item)
    if not isinstance(request, dict):
        raise UpdateError("Запрос должен быть JSON-объектом")
    return request


def main() -> int:
    config_path = Path(CONFIG_PATH)
    if not config_path.is_file():
        print(f"Нет конфигурации {config_path}", file=sys.stderr)
        return 2
    if os.stat(config_path).st_mode & 0o022:
        print("Конфигурация updater не должна быть доступна на запись группе/другим", file=sys.stderr)
        return 2
    try:
        config = load_config(config_path)
        configure_logging(config)
        lock_path = Path(config["state_file"]).with_suffix(".lock")
        lock_path.parent.mkdir(parents=True, exist_ok=True)
        with open(lock_path, "w", encoding="utf-8") as lock:
            try:
                fcntl.flock(lock.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
            except BlockingIOError:
                log.info("Другой updater уже работает — выходим")
                return 0
            request = take_request(config)
            if not request:
                return 0
            log.info("Запрос: %s", json.dumps(request, ensure_ascii=False))
            try:
                process_request(config, request)
                return 0
            except Exception as error:
                log.exception("Обновление не выполнено")
                write_status(
                    config,
                    phase="failed",
                    progress=None,
                    message="Обновление не выполнено",
                    error=str(error),
                    finishedAt=now(),
                    lastRequest=request,
                )
                return 1
    except Exception as error:
        print(f"SelfCRM updater: {error}", file=sys.stderr)
        return 2


if __name__ == "__main__":
    sys.exit(main())
