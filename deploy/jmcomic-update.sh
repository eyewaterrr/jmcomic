#!/usr/bin/env bash
# 跟进 jmcomic 更新。由 jmcomic-update.timer 每天 04:30 运行；下载出错时服务会写
# /var/lib/jmcomic/update-request，由 jmcomic-update.path 立即触发一次。
#
# 有同一大版本内的新版本时：等正在执行的任务结束 → 停服务 → 升级 → 自检 → 启动服务；
# 自检不通过就装回原版本。大版本（如 3.x）只提醒，不自动升级。
# 结果写到 /var/lib/jmcomic/update-status.json（Bot 的 /status 会显示），有变化时私聊通知所有者。
set -euo pipefail

APP="${JM_APP_DIR:-/opt/jmcomic}"
DATA="${JM_DATA_DIR:-/var/lib/jmcomic}"
ENV_FILE="${JM_ENV_FILE:-/etc/jmcomic/jmcomic.env}"
LOCK_FILE="${JM_LOCK_FILE:-$APP/.deploy.lock}"
PY="$APP/venv/bin/python"
PIP="$APP/venv/bin/pip"
STATUS="$DATA/update-status.json"

exec 9>>"$LOCK_FILE"
# 先消费触发文件，否则锁被占用时 PathExists 会反复拉起本脚本。
rm -f "$DATA/update-request"
flock -n 9 || { echo "正在安装或检查更新，本次跳过" >&2; exit 0; }
. "$ENV_FILE"

notify() {
    printf 'url = "https://api.telegram.org/bot%s/sendMessage"\n' "$TG_BOT_TOKEN" |
        curl -q -4 -fsS -m 20 --config - --data-urlencode "chat_id=$TG_OWNER_ID" --data-urlencode "text=$1" |
        "$PY" -c 'import json, sys; sys.exit(0 if json.load(sys.stdin).get("ok") is True else 1)' 2>/dev/null
}

last_notified_major=$("$PY" - "$STATUS" <<'EOF'
import json, sys
from pathlib import Path
try:
    last = json.loads(Path(sys.argv[1]).read_text()).get("last_notified_major", 0)
except (FileNotFoundError, ValueError, AttributeError):
    last = 0
print(last if type(last) is int and last > 0 else 0)
EOF
)

record() {  # 结果 当前版本 最新版本 说明
    local tmp
    tmp=$(mktemp "$DATA/.update-status.XXXXXX")
    "$PY" - "$@" "$last_notified_major" > "$tmp" <<'EOF'
import json, sys, time
result, current, latest, message, last = sys.argv[1:]
print(json.dumps({"checked_at": int(time.time()), "result": result, "current": current,
                  "latest": latest, "message": message, "last_notified_major": int(last)}, ensure_ascii=False))
EOF
    chown jmcomic:jmcomic "$tmp"
    mv "$tmp" "$STATUS"
}

selftest() {
    (cd "$APP" && runuser -u jmcomic -- env HOME="$DATA" "$PY" -m jmshelf.selftest)
}

if ! current=$("$PY" -c 'import importlib.metadata as m; print(m.version("jmcomic"))'); then
    record error "" "" "无法读取当前版本，已跳过升级"
    exit 1
fi
if ! latest=$(curl -q -4 -fsS -m 30 https://pypi.org/pypi/jmcomic/json |
    "$PY" -c 'import json, sys; print(json.load(sys.stdin)["info"]["version"])' 2>/dev/null) || [ -z "$latest" ]; then
    record error "$current" "" "查询 PyPI 失败，明天再试"
    exit 1
fi

decision=$("$PY" - "$current" "$latest" <<'EOF'
import sys
from pip._vendor.packaging.version import Version
cur, new = Version(sys.argv[1]), Version(sys.argv[2])
print("no" if new <= cur else "major" if new.major != cur.major else "yes")
EOF
) || decision=""
case "$decision" in
    no)
        record uptodate "$current" "$latest" "已是最新（$current）"
        exit 0 ;;
    major)
        new_major=$("$PY" -c 'import sys
from pip._vendor.packaging.version import Version
print(Version(sys.argv[1]).major)' "$latest")
        note="有大版本 $latest，需要人工确认后升级"
        if (( new_major > last_notified_major )); then
            if notify "jmcomic 发布了大版本 $latest（当前 $current），可能有不兼容的改动，没有自动升级。"; then
                last_notified_major=$new_major
            else
                note+="（通知失败，下次重试）"
            fi
        fi
        record skipped "$current" "$latest" "$note"
        exit 0 ;;
    yes) ;;
    *)
        record error "$current" "$latest" "无法判断版本，已跳过升级"
        exit 1 ;;
esac

# 只读检查，查不到队列状态时不能当成空闲。最多等 30 分钟。
for ((i=0; ; i++)); do
    if ! running=$("$PY" -c 'import sqlite3, sys
from pathlib import Path
db = sqlite3.connect(Path(sys.argv[1]).resolve().as_uri() + "?mode=ro", uri=True)
print(db.execute("SELECT COUNT(*) FROM jobs WHERE status=?", ("running",)).fetchone()[0])' "$DATA/jmshelf.db") ||
        [[ ! $running =~ ^[0-9]+$ ]]; then
        record error "$current" "$latest" "无法查询任务状态，已跳过升级"
        exit 1
    fi
    [ "$running" = 0 ] && break
    if (( i == 30 )); then
        record skipped "$current" "$latest" "等待 30 分钟后仍有任务在运行，下次再试"
        exit 0
    fi
    sleep 60
done

# 停服到恢复之间，异常退出也要尝试拉起原先在运行的服务。
was_active=0
if systemctl is-active --quiet jmcomic; then
    was_active=1
elif [ "$?" -ne 3 ]; then  # 3 表示服务未运行，其余错误不能推断停服前的状态
    record error "$current" "$latest" "无法确认服务状态，已跳过升级"
    exit 1
fi
trap 'if (( was_active )); then systemctl start jmcomic; fi' EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
if ! systemctl stop jmcomic; then
    record error "$current" "$latest" "停服失败，已跳过升级"
    exit 1
fi
if "$PIP" install -q "jmcomic==$latest" && out=$(selftest); then
    result=upgraded
    version=$latest
    note="已从 $current 升级到 $latest，自检通过"
    message="jmcomic $note。
$out"
else
    if ! "$PIP" install -q "jmcomic==$current"; then
        record error "$current" "$latest" "升级失败，装回 $current 也失败，请人工检查"
        exit 1
    fi
    if selftest >/dev/null; then
        check="原版本自检正常"
    else
        check="原版本自检也没通过，可能是 JM 暂时不可用"
    fi
    result=rollback
    version=$current
    note="$latest 升级或自检失败，已装回 $current（$check）"
    message="jmcomic $note。"
fi

if (( was_active )) && ! systemctl start jmcomic; then
    record error "$version" "$latest" "$note，启动服务失败"
    exit 1
fi
trap - EXIT INT TERM
record "$result" "$version" "$latest" "$note"
notify "$message" || echo "发送更新通知失败" >&2
if (( was_active )); then
    sleep 15
    if ! systemctl is-active --quiet jmcomic; then
        notify "jmcomic 服务在升级检查后没有正常启动，请用 journalctl -u jmcomic 查看日志。" || echo "发送告警失败" >&2
    fi
fi
