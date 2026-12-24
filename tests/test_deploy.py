"""运行部署脚本，真实 flock 和 SQLite；网络、用户管理、pip 和 systemd 都用桩。"""
import fcntl
import json
import sqlite3
import subprocess
import sys
from pathlib import Path
from types import SimpleNamespace

import pytest

DEPLOY = Path(__file__).resolve().parents[1] / "deploy"
TOKEN = "123:fake-secret"


def stub(path, body):
    path.write_text("#!/bin/bash\nset -eu\n" + body)
    path.chmod(0o755)


@pytest.fixture
def deploy(tmp_path):
    app, data = tmp_path / "app", tmp_path / "data dir"
    bindir = app / "venv/bin"
    units = tmp_path / "units"
    for folder in (bindir, data, units):
        folder.mkdir(parents=True)
    env_file = tmp_path / "etc/jmcomic.env"
    env_file.parent.mkdir()
    env_file.write_text(f"TG_BOT_TOKEN={TOKEN}\nTG_OWNER_ID=42\n")
    log, urls = tmp_path / "commands", tmp_path / "urls"
    log.touch()
    urls.touch()
    lock = tmp_path / "lock"
    db = sqlite3.connect(data / "jmshelf.db", isolation_level=None)
    db.execute("CREATE TABLE jobs(status TEXT)")

    stub(bindir / "python", r'''
if [[ "$1" == -c && "$2" == *importlib.metadata* ]]; then
    echo 2.7.10
elif [[ "$1" == - && $# == 3 && -v DECISION ]]; then
    echo "$DECISION"
    exit "${DECISION_RC:-0}"
else
    exec "$TEST_PY" "$@"
fi
''')
    stub(bindir / "curl", r'''
echo "curl $*" >> "$LOG"
if [[ "$*" == *pypi.org* ]]; then
    printf '{"info":{"version":"%s"}}' "$LATEST"
    exit "${PYPI_RC:-0}"
fi
cat >> "$URLS"
echo "$REPLY"
exit "${NOTIFY_RC:-0}"
''')
    stub(bindir / "systemctl", r'''
echo "systemctl $*" >> "$LOG"
case "$1" in
    is-active) exit "${ACTIVE_RC:-0}" ;;
    stop) exit "${STOP_RC:-0}" ;;
    start) exit "${START_RC:-0}" ;;
esac
''')
    stub(bindir / "pip", r'''
echo "pip $*" >> "$LOG"
case "$*" in
    *jmcomic==2.7.10) exit "${ROLLBACK_RC:-0}" ;;
    *jmcomic==*)
        if [[ -v INTERRUPT ]]; then kill -TERM "$PPID"; fi
        exit "${PIP_RC:-0}" ;;
esac
''')
    stub(bindir / "runuser", r'''
echo "selftest $*" >> "$LOG"
echo "自检"
exit "${TEST_RC:-0}"
''')
    stub(bindir / "sleep", 'echo "sleep $*" >> "$LOG"')
    stub(bindir / "chown", "exit 0")
    stub(bindir / "id", "echo 0")
    stub(bindir / "useradd", "exit 1")
    # 去掉仅 root 能用的属主、属组选项，仍实际复制到临时目录。
    stub(bindir / "install", r'''
args=()
while (($#)); do
    case "$1" in
        -o|-g) shift 2 ;;
        *) args+=("$1"); shift ;;
    esac
done
exec /usr/bin/install "${args[@]}"
''')

    def run(script="jmcomic-update.sh", code=0, **settings):
        env = dict(PATH=f"{bindir}:/usr/bin:/bin", HOME=str(tmp_path), TMPDIR=str(tmp_path),
                   PYTHONDONTWRITEBYTECODE="1", TEST_PY=sys.executable, LOG=str(log), URLS=str(urls),
                   JM_APP_DIR=str(app), JM_DATA_DIR=str(data), JM_ENV_FILE=str(env_file),
                   JM_LOCK_FILE=str(lock), JM_UNIT_DIR=str(units), LATEST="2.8.0", REPLY='{"ok":true}')
        result = subprocess.run(["bash", DEPLOY / script], env=env | settings, cwd=tmp_path,
                                capture_output=True, text=True, timeout=15)
        assert result.returncode == code, result.stderr
        assert TOKEN not in log.read_text() + result.stderr + result.stdout
        if script == "jmcomic-update.sh" and (data / "update-status.json").exists():
            return json.loads((data / "update-status.json").read_text())

    yield SimpleNamespace(run=run, app=app, data=data, db=db, log=log, urls=urls, lock=lock, env=env_file)
    db.close()


@pytest.mark.parametrize("settings", [
    {"PYPI_RC": "22"}, {"LATEST": ""}, {"LATEST": "invalid"},
    {"DECISION": ""}, {"DECISION": "maybe"}, {"DECISION": "yes", "DECISION_RC": "1"},
])
def test_unknown_version_never_stops_service(deploy, settings):
    assert deploy.run(code=1, **settings)["result"] == "error"
    assert "systemctl" not in deploy.log.read_text() and "pip " not in deploy.log.read_text()


def test_db_read_failure_never_creates_db_or_stops_service(deploy):
    deploy.db.close()
    path = deploy.data / "jmshelf.db"
    path.unlink()
    assert deploy.run(code=1)["result"] == "error"
    assert not path.exists()
    path.write_bytes(b"broken")
    assert deploy.run(code=1)["result"] == "error"
    assert "systemctl" not in deploy.log.read_text()


def test_busy_queue_defers_update(deploy):
    deploy.db.execute("INSERT INTO jobs VALUES ('running')")
    status = deploy.run()
    assert status["result"] == "skipped" and "30" in status["message"]
    assert deploy.log.read_text().count("sleep 60") == 30
    assert "systemctl" not in deploy.log.read_text() and "pip " not in deploy.log.read_text()


@pytest.mark.parametrize("reply", [{"REPLY": '{"ok":false}'}, {"REPLY": "invalid"}, {"NOTIFY_RC": "22"}])
def test_major_retries_failed_notification_and_remembers_success(deploy, reply):
    assert deploy.run(LATEST="3.0", **reply)["last_notified_major"] == 0
    status = deploy.run(LATEST="3.1")
    assert status["result"] == "skipped" and status["last_notified_major"] == 3
    assert deploy.run(LATEST="2.7.10")["result"] == "uptodate"
    assert deploy.run(LATEST="broken", code=1)["last_notified_major"] == 3
    assert deploy.run(LATEST="3.2")["last_notified_major"] == 3
    assert deploy.run(LATEST="4.0")["last_notified_major"] == 4
    assert deploy.run(LATEST="3.3")["last_notified_major"] == 4
    assert deploy.urls.read_text().splitlines() == [f'url = "https://api.telegram.org/bot{TOKEN}/sendMessage"'] * 3
    log = deploy.log.read_text()
    assert log.count("curl -q -4 -fsS -m 20 --config -") == 3 and "systemctl" not in log


@pytest.mark.parametrize("settings", [{}, {"PIP_RC": "1"}, {"TEST_RC": "1"}])
def test_upgrade_or_rollback_before_restart(deploy, settings):
    deploy.db.execute("INSERT INTO jobs VALUES ('queued')")
    (deploy.data / "update-request").touch()
    status = deploy.run(**settings)
    assert not (deploy.data / "update-request").exists()
    log = deploy.log.read_text()
    assert log.index("systemctl stop") < log.index("pip install -q jmcomic==2.8.0") < log.index("systemctl start")
    assert log.count("systemctl start") == 1
    if settings:
        assert status["result"] == "rollback" and status["current"] == "2.7.10"
        assert log.index("pip install -q jmcomic==2.7.10") < log.index("systemctl start")
    else:
        assert status["result"] == "upgraded" and status["current"] == "2.8.0"
        assert "jmcomic==2.7.10" not in log


@pytest.mark.parametrize("active,starts", [("0", 1), ("3", 0)])
def test_interrupted_update_only_restarts_previously_active_service(deploy, active, starts):
    deploy.run(code=143, ACTIVE_RC=active, INTERRUPT="1")
    assert deploy.log.read_text().count("systemctl start jmcomic") == starts


def test_stop_failure_prevents_pip(deploy):
    assert deploy.run(code=1, STOP_RC="1")["result"] == "error"
    assert "pip install" not in deploy.log.read_text()


def test_unknown_service_state_prevents_stop(deploy):
    assert deploy.run(code=1, ACTIVE_RC="1")["result"] == "error"
    assert "systemctl stop" not in deploy.log.read_text()


def test_failed_rollback_still_restarts(deploy):
    status = deploy.run(code=1, PIP_RC="1", ROLLBACK_RC="1")
    assert status["result"] == "error" and "装回" in status["message"]
    assert deploy.log.read_text().endswith("systemctl start jmcomic\n")


def test_start_failure_triggers_one_last_attempt(deploy):
    assert deploy.run(code=1, START_RC="1")["result"] == "error"
    assert deploy.log.read_text().count("systemctl start jmcomic") == 2


def test_installer_and_updater_share_lock(deploy):
    trigger = deploy.data / "update-request"
    trigger.touch()
    with deploy.lock.open("w") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        deploy.run()
        deploy.run("install.sh", code=1)
    assert not trigger.exists() and not deploy.log.read_text() and not (deploy.app / "jmshelf").exists()


def test_install_keeps_previous_code_and_manual_disable(deploy):
    deploy.env.unlink()
    deploy.run("install.sh")
    options = [s for s in deploy.env.read_text().splitlines() if s.startswith("# JM_")]
    assert len(options) == 7 and all(s.split("=")[1].isdigit() for s in options)
    deploy.env.write_text("TG_OWNER_ID=77\n")
    (deploy.app / "jmshelf/old").touch()
    deploy.run("install.sh")
    assert deploy.env.read_text() == "TG_OWNER_ID=77\n"
    assert (deploy.app / "jmshelf.prev/old").exists() and not (deploy.app / "jmshelf/old").exists()
    log = deploy.log.read_text()
    assert log.count("systemctl daemon-reload") == 2
    assert log.count("systemctl enable --now jmcomic-update.timer jmcomic-update.path") == 1
