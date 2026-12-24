#!/usr/bin/env bash
# 安装或更新服务：sudo deploy/install.sh
# 代码复制到 /opt/jmcomic，数据在 /var/lib/jmcomic，配置在 /etc/jmcomic/jmcomic.env。
# 不会覆盖已有的配置文件；不会自动重启服务。
set -euo pipefail

REPO="$(cd "$(dirname "$0")/.." && pwd)"
APP="${JM_APP_DIR:-/opt/jmcomic}"
DATA="${JM_DATA_DIR:-/var/lib/jmcomic}"
ENV_FILE="${JM_ENV_FILE:-/etc/jmcomic/jmcomic.env}"
LOCK_FILE="${JM_LOCK_FILE:-$APP/.deploy.lock}"
UNIT_DIR="${JM_UNIT_DIR:-/etc/systemd/system}"

if [ "$(id -u)" -ne 0 ]; then
    echo "请用 sudo 运行" >&2
    exit 1
fi

install -d -m 755 "$APP"
exec 9>>"$LOCK_FILE"
flock -n 9 || { echo "正在安装或检查更新，请稍后重试" >&2; exit 1; }
id jmcomic >/dev/null 2>&1 || useradd --system --home-dir "$DATA" --shell /usr/sbin/nologin jmcomic
install -d -o root -g jmcomic -m 750 "$(dirname "$ENV_FILE")"
install -d -o jmcomic -g jmcomic -m 750 "$DATA"

rm -rf "$APP/jmshelf.new"
cp -r "$REPO/jmshelf" "$APP/jmshelf.new"
find "$APP/jmshelf.new" -name __pycache__ -prune -exec rm -rf {} +
chown -R root:root "$APP/jmshelf.new"
chmod -R u=rwX,go=rX "$APP/jmshelf.new"
install -m 644 "$REPO/requirements.txt" "$APP/requirements.txt"

[ -x "$APP/venv/bin/python" ] || python3 -m venv "$APP/venv"
"$APP/venv/bin/pip" install -q --upgrade pip
"$APP/venv/bin/pip" install -q -r "$APP/requirements.txt"

if [ -d "$APP/jmshelf" ]; then
    rm -rf "$APP/jmshelf.prev"
    mv "$APP/jmshelf" "$APP/jmshelf.prev"
fi
mv "$APP/jmshelf.new" "$APP/jmshelf"

if [ ! -f "$ENV_FILE" ]; then
    install -o root -g jmcomic -m 640 "$REPO/deploy/jmcomic.env.example" "$ENV_FILE"
    echo "已生成 $ENV_FILE，请填写后再启动：sudo micro $ENV_FILE"
fi

install -d -m 755 "$APP/bin"
install -m 755 "$REPO/deploy/jmcomic-update.sh" "$APP/bin/jmcomic-update.sh"
first_install=0
if [ ! -e "$UNIT_DIR/jmcomic-update.timer" ]; then
    first_install=1
fi
for unit in jmcomic.service jmcomic-update.service jmcomic-update.timer jmcomic-update.path; do
    install -m 644 "$REPO/deploy/$unit" "$UNIT_DIR/$unit"
done
systemctl daemon-reload
if (( first_install )); then
    systemctl enable --now jmcomic-update.timer jmcomic-update.path
fi
echo "安装完成。启动或重启：sudo systemctl restart jmcomic；查看日志：journalctl -u jmcomic -f"
echo "jmcomic 自动更新：每天 04:30 检查（jmcomic-update.timer），手动检查：sudo systemctl start jmcomic-update"
