#!/usr/bin/env bash
# Install Webdisk as a systemd service on Linux. The app data stays outside the
# code directory so reinstalling the application never removes user data.
set -Eeuo pipefail

log() { printf '[webdisk-install] %s\n' "$*"; }
die() { printf '[webdisk-install] ERROR: %s\n' "$*" >&2; exit 1; }

[[ "$(uname -s)" == Linux ]] || die '此安装脚本仅支持 Linux。'
[[ ! -f /etc/alpine-release ]] || die 'Alpine/musl 暂不支持此 systemd 安装脚本；请使用 glibc Linux。'
[[ "$(id -u)" == 0 ]] || die '请使用 root 运行，例如：curl ... | sudo bash。'
command -v systemctl >/dev/null 2>&1 || die '未找到 systemd/systemctl；本脚本需要 systemd。'
[[ -d /run/systemd/system ]] || die 'systemd 当前未运行；请在启用了 systemd 的 Linux 主机上安装。'
command -v curl >/dev/null 2>&1 || die '缺少 curl。'
command -v tar >/dev/null 2>&1 || die '缺少 tar。'
command -v sha256sum >/dev/null 2>&1 || die '缺少 sha256sum。'
command -v awk >/dev/null 2>&1 || die '缺少 awk。'
command -v realpath >/dev/null 2>&1 || die '缺少 realpath。'
command -v useradd >/dev/null 2>&1 || die '缺少 useradd。'
command -v groupadd >/dev/null 2>&1 || die '缺少 groupadd。'
command -v getent >/dev/null 2>&1 || die '缺少 getent。'
command -v install >/dev/null 2>&1 || die '缺少 install。'
command -v runuser >/dev/null 2>&1 || die '缺少 runuser（通常由 util-linux 提供）。'

if ! command -v xz >/dev/null 2>&1; then
    log '正在安装解压 Node.js 官方发行包所需的 xz 工具…'
    if command -v apt-get >/dev/null 2>&1; then
        apt-get update
        apt-get install -y xz-utils
    elif command -v dnf >/dev/null 2>&1; then
        dnf install -y xz
    elif command -v yum >/dev/null 2>&1; then
        yum install -y xz
    else
        die '缺少 xz，且未检测到 apt-get、dnf 或 yum；请先安装 xz-utils。'
    fi
fi

normalize_path() {
    local input="$1" base="$2" result
    [[ -n "$input" ]] || die '安装路径不能为空。'
    if [[ "$input" != /* ]]; then input="$base/$input"; fi
    result="$(realpath -m -- "$input")" || die "无法解析路径：$input"
    [[ "$result" != / ]] || die '不能将根目录 / 用作安装、数据或 Node.js 目录。'
    [[ "$result" =~ ^/[A-Za-z0-9._/+:-]+$ ]] || die "路径包含 systemd 不支持的字符或空格：$result"
    printf '%s\n' "$result"
}

is_same_or_child() {
    [[ "$1" == "$2" || "$1" == "$2/"* ]]
}
paths_overlap() {
    is_same_or_child "$1" "$2" || is_same_or_child "$2" "$1"
}

INSTALL_DIR="$(normalize_path "${INSTALL_DIR:-/opt/webdisk}" "$PWD")"
DATA_DIR="$(normalize_path "${NODE_DATA_DIR:-${DATA_DIR:-/var/lib/webdisk}}" /var/lib)"
STORAGE_ROOT="$(normalize_path "${NODE_STORAGE_ROOT:-$DATA_DIR/storage}" "$DATA_DIR")"
DB_PATH="$(normalize_path "${NODE_DB_PATH:-$DATA_DIR/webdisk.sqlite}" "$DATA_DIR")"
DB_PARENT="$(dirname -- "$DB_PATH")"
ASSETS_DIR="$(normalize_path "${NODE_ASSETS_DIR:-$INSTALL_DIR/public}" "$INSTALL_DIR")"
NODE_INSTALL_ROOT="$(normalize_path "${NODE_INSTALL_ROOT:-/opt/webdisk-node}" /opt)"

is_protected_system_path() {
    case "$1" in
        /|/bin|/boot|/dev|/etc|/lib|/lib64|/proc|/run|/sbin|/sys|/usr) return 0 ;;
        /bin/*|/boot/*|/dev/*|/etc/*|/lib/*|/lib64/*|/proc/*|/run/*|/sbin/*|/sys/*|/usr/*) return 0 ;;
        /var|/var/lib|/var/log|/var/cache|/var/tmp|/var/spool|/var/backups|/var/opt|/var/lock) return 0 ;;
        /home|/root|/root/*|/tmp|/tmp/*|/mnt|/media|/srv) return 0 ;;
        *) return 1 ;;
    esac
}
is_protected_system_path "$INSTALL_DIR" && die "请将程序安装在专用目录中，而不是系统目录：$INSTALL_DIR"
is_protected_system_path "$NODE_INSTALL_ROOT" && die "请将 Node.js 运行时安装在专用目录中，而不是系统目录：$NODE_INSTALL_ROOT"
for path in "$DATA_DIR" "$STORAGE_ROOT" "$DB_PARENT"; do
    is_protected_system_path "$path" && die "为避免开放系统目录写权限，请为应用数据选择专用路径：$path"
done
[[ ! -L "$DB_PATH" && ( ! -e "$DB_PATH" || -f "$DB_PATH" ) ]] || die "NODE_DB_PATH 必须是普通文件，不能是目录或符号链接：$DB_PATH"
for path in "$DATA_DIR" "$STORAGE_ROOT" "$DB_PARENT" "$NODE_INSTALL_ROOT"; do
    paths_overlap "$INSTALL_DIR" "$path" && die "安装目录不能与数据或运行时目录重叠：$INSTALL_DIR / $path"
done
for path in "$DATA_DIR" "$STORAGE_ROOT" "$DB_PARENT"; do
    paths_overlap "$NODE_INSTALL_ROOT" "$path" && die "Node.js 运行时目录不能与数据目录重叠：$NODE_INSTALL_ROOT / $path"
done

HOST="${HOST:-0.0.0.0}"
[[ "$HOST" =~ ^[A-Za-z0-9._:-]+$ ]] || die 'HOST 只能包含主机名或 IP 地址字符。'
PORT="${PORT:-8100}"
[[ "$PORT" =~ ^[0-9]+$ ]] || die 'PORT 必须是 1 到 65535 之间的整数。'
PORT_NUMBER=$((10#$PORT))
(( PORT_NUMBER >= 1 && PORT_NUMBER <= 65535 )) || die 'PORT 必须是 1 到 65535 之间的整数。'
PORT="$PORT_NUMBER"
NODE_TRUST_PROXY="${NODE_TRUST_PROXY:-false}"
[[ "$NODE_TRUST_PROXY" == true || "$NODE_TRUST_PROXY" == false ]] || die 'NODE_TRUST_PROXY 只能设为 true 或 false。'
NODE_SCHEDULE_INTERVAL_MS="${NODE_SCHEDULE_INTERVAL_MS:-3600000}"
[[ "$NODE_SCHEDULE_INTERVAL_MS" =~ ^[0-9]+$ || "$NODE_SCHEDULE_INTERVAL_MS" == off ]] || die 'NODE_SCHEDULE_INTERVAL_MS 必须是毫秒整数或 off。'

SERVICE_NAME="${SERVICE_NAME:-webdisk}"
[[ "$SERVICE_NAME" =~ ^[A-Za-z0-9_.@-]+$ ]] || die 'SERVICE_NAME 格式无效。'
SERVICE_USER='webdisk'
UNIT_FILE="/etc/systemd/system/${SERVICE_NAME}.service"
ENV_DIR='/etc/webdisk'
ENV_FILE="$ENV_DIR/webdisk.env"
[[ ! -e "$UNIT_FILE" ]] || die "$UNIT_FILE 已存在；为避免覆盖现有服务，安装已中止。"
[[ ! -e "$ENV_FILE" ]] || die "$ENV_FILE 已存在；为避免覆盖现有配置，安装已中止。"

INSTALL_DIR_HAS_APP=false
if [[ -e "$INSTALL_DIR" ]]; then
    [[ -d "$INSTALL_DIR" ]] || die "安装路径已存在且不是目录：$INSTALL_DIR"
    shopt -s nullglob dotglob
    existing_entries=("$INSTALL_DIR"/*)
    if ((${#existing_entries[@]} > 0)); then
        if [[ ! -f "$INSTALL_DIR/package.json" || ! -f "$INSTALL_DIR/src/node/server.js" || ! -d "$INSTALL_DIR/public" ]]; then
            die "$INSTALL_DIR 非空且不是 Webdisk 源码；为避免覆盖现有文件，请备份后清空，或设置其他 INSTALL_DIR。"
        fi
        INSTALL_DIR_HAS_APP=true
        log "检测到已有 Webdisk 源码，将保留并复用：$INSTALL_DIR"
    fi
fi

TMP_DIR="$(mktemp -d)"
cleanup() { rm -rf -- "$TMP_DIR"; }
trap cleanup EXIT

# When run from a checkout, reuse its source. When piped from GitHub, download
# the repository archive separately because stdin is not a usable source tree.
SOURCE_DIR=''
SCRIPT_SOURCE="${BASH_SOURCE[0]:-}"
if [[ -n "$SCRIPT_SOURCE" && -f "$SCRIPT_SOURCE" ]]; then
    SCRIPT_DIR="$(cd -- "$(dirname -- "$SCRIPT_SOURCE")" && pwd -P)"
    CANDIDATE_SOURCE="$(cd -- "$SCRIPT_DIR/.." && pwd -P)"
    if [[ -f "$CANDIDATE_SOURCE/package.json" && -f "$CANDIDATE_SOURCE/src/node/server.js" ]]; then
        SOURCE_DIR="$CANDIDATE_SOURCE"
    fi
fi
if [[ -z "$SOURCE_DIR" ]]; then
    log '正在下载 Webdisk 源码…'
    curl --fail --silent --show-error --location --retry 3 \
        'https://codeload.github.com/Limkco/webdisk/tar.gz/refs/heads/main' \
        --output "$TMP_DIR/webdisk.tar.gz"
    mkdir -p "$TMP_DIR/source"
    tar -xzf "$TMP_DIR/webdisk.tar.gz" --strip-components=1 -C "$TMP_DIR/source"
    SOURCE_DIR="$TMP_DIR/source"
fi
[[ -f "$SOURCE_DIR/package.json" && -f "$SOURCE_DIR/src/node/server.js" ]] || die '下载的源码不完整或不包含 Node.js 自托管服务。'

case "$(uname -m)" in
    x86_64|amd64) NODE_ARCH='x64' ;;
    aarch64|arm64) NODE_ARCH='arm64' ;;
    armv7l) NODE_ARCH='armv7l' ;;
    *) die "暂不支持此 CPU 架构：$(uname -m)（支持 x86_64、aarch64/arm64、armv7l）。" ;;
esac

log '正在检查并安装 Node.js 22 最新维护版本…'
curl --fail --silent --show-error --location --retry 3 \
    'https://nodejs.org/dist/latest-v22.x/SHASUMS256.txt' \
    --output "$TMP_DIR/SHASUMS256.txt"
NODE_ARCHIVE="$(awk -v arch="$NODE_ARCH" '$2 ~ ("^node-v22\\.[0-9]+\\.[0-9]+-linux-" arch "\\.tar\\.xz$") { print $2; exit }' "$TMP_DIR/SHASUMS256.txt")"
[[ -n "$NODE_ARCHIVE" ]] || die "Node.js 22 官方发行清单中没有 linux-$NODE_ARCH 安装包。"
NODE_SHA256="$(awk -v file="$NODE_ARCHIVE" '$2 == file { print $1; exit }' "$TMP_DIR/SHASUMS256.txt")"
[[ "$NODE_SHA256" =~ ^[A-Fa-f0-9]{64}$ ]] || die "无法读取 $NODE_ARCHIVE 的 SHA-256 校验值。"
NODE_VERSION="${NODE_ARCHIVE#node-v}"
NODE_VERSION="${NODE_VERSION%%-linux-*}"
NODE_HOME="$NODE_INSTALL_ROOT/v${NODE_VERSION}-linux-${NODE_ARCH}"
NODE_BIN="$NODE_HOME/bin/node"
NPM_BIN="$NODE_HOME/bin/npm"

if [[ ! -x "$NODE_BIN" || ! -x "$NPM_BIN" ]]; then
    curl --fail --silent --show-error --location --retry 3 \
        "https://nodejs.org/dist/latest-v22.x/$NODE_ARCHIVE" \
        --output "$TMP_DIR/$NODE_ARCHIVE"
    printf '%s  %s\n' "$NODE_SHA256" "$TMP_DIR/$NODE_ARCHIVE" | sha256sum --check --status \
        || die 'Node.js 安装包 SHA-256 校验失败。'
    tar -xJf "$TMP_DIR/$NODE_ARCHIVE" -C "$TMP_DIR"
    EXTRACTED_NODE="$TMP_DIR/node-v${NODE_VERSION}-linux-${NODE_ARCH}"
    [[ -x "$EXTRACTED_NODE/bin/node" && -x "$EXTRACTED_NODE/bin/npm" ]] || die 'Node.js 官方安装包内容不完整。'
    install -d -m 0755 "$NODE_INSTALL_ROOT"
    if [[ -e "$NODE_HOME" ]]; then
        die "Node.js 目标路径已存在但不完整：$NODE_HOME"
    fi
    mv -- "$EXTRACTED_NODE" "$NODE_HOME"
fi
[[ "$("$NODE_BIN" -p 'process.versions.node')" == "$NODE_VERSION" ]] || die '安装后的 Node.js 版本校验失败。'

if getent passwd "$SERVICE_USER" >/dev/null 2>&1; then
    SERVICE_GROUP="$(id -gn "$SERVICE_USER")"
else
    if getent group "$SERVICE_USER" >/dev/null 2>&1; then
        SERVICE_GROUP="$SERVICE_USER"
    else
        groupadd --system "$SERVICE_USER"
        SERVICE_GROUP="$SERVICE_USER"
    fi
    NOLOGIN="$(command -v nologin || printf '%s' /usr/sbin/nologin)"
    useradd --system --gid "$SERVICE_GROUP" --home-dir "$DATA_DIR" --shell "$NOLOGIN" "$SERVICE_USER"
fi

log "正在安装到 $INSTALL_DIR…"
install -d -o "$SERVICE_USER" -g "$SERVICE_GROUP" -m 0750 \
    "$INSTALL_DIR" "$DATA_DIR" "$STORAGE_ROOT" "$DB_PARENT"
if [[ "$INSTALL_DIR_HAS_APP" == false ]]; then
    tar -C "$SOURCE_DIR" \
        --exclude='.git' --exclude='node_modules' --exclude='data' --exclude='.wrangler' \
        --exclude='coverage' --exclude='dist' --exclude='out' \
        -cf - . | tar -C "$INSTALL_DIR" -xf -
fi
chown -R "$SERVICE_USER:$SERVICE_GROUP" "$INSTALL_DIR"
chown "$SERVICE_USER:$SERVICE_GROUP" "$DATA_DIR" "$STORAGE_ROOT" "$DB_PARENT"
if [[ -e "$DB_PATH" ]]; then chown "$SERVICE_USER:$SERVICE_GROUP" "$DB_PATH"; fi
for suffix in -wal -shm; do
    [[ ! -e "$DB_PATH$suffix" ]] || chown "$SERVICE_USER:$SERVICE_GROUP" "$DB_PATH$suffix"
done

log '正在安装生产依赖…'
(
    cd -- "$INSTALL_DIR"
    runuser -u "$SERVICE_USER" -- env HOME="$DATA_DIR" PATH="$NODE_HOME/bin:/usr/local/bin:/usr/bin:/bin" \\
        "$NPM_BIN" install --omit=dev --no-audit --no-fund
)

install -d -o root -g root -m 0755 "$ENV_DIR"
if [[ -z "${SESSION_SECRET:-}" ]]; then
    SESSION_SECRET="$("$NODE_BIN" -e "console.log(require('node:crypto').randomBytes(32).toString('base64url'))")"
fi
# EnvironmentFile values are kept unquoted; accept a conservative character set
# so spaces, comments, or newlines cannot change the generated systemd config.
[[ "$SESSION_SECRET" =~ ^[A-Za-z0-9._~+/=-]{32,}$ ]] || die 'SESSION_SECRET 需至少 32 个安全字符（字母、数字或 . _ ~ + / = -）。'
umask 077
cat > "$ENV_FILE" <<EOF
HOST=$HOST
PORT=$PORT
NODE_DATA_DIR=$DATA_DIR
NODE_DB_PATH=$DB_PATH
NODE_STORAGE_ROOT=$STORAGE_ROOT
NODE_ASSETS_DIR=$ASSETS_DIR
NODE_SCHEDULE_INTERVAL_MS=$NODE_SCHEDULE_INTERVAL_MS
NODE_TRUST_PROXY=$NODE_TRUST_PROXY
SESSION_SECRET=$SESSION_SECRET
EOF
chown root:root "$ENV_FILE"
chmod 0600 "$ENV_FILE"

cat > "$UNIT_FILE" <<EOF
[Unit]
Description=Webdisk self-hosted file manager
Wants=network-online.target
After=network-online.target

[Service]
Type=simple
User=$SERVICE_USER
Group=$SERVICE_GROUP
WorkingDirectory=$INSTALL_DIR
EnvironmentFile=$ENV_FILE
ExecStart=$NODE_BIN $INSTALL_DIR/src/node/server.js
Restart=on-failure
RestartSec=5s
TimeoutStopSec=30s
UMask=0077
NoNewPrivileges=true
PrivateTmp=true
ProtectSystem=strict
ReadWritePaths=$DATA_DIR $STORAGE_ROOT $DB_PARENT

[Install]
WantedBy=multi-user.target
EOF
chmod 0644 "$UNIT_FILE"

systemctl daemon-reload
if ! systemctl enable --now "${SERVICE_NAME}.service"; then
    journalctl -u "${SERVICE_NAME}.service" -n 60 --no-pager >&2 || true
    die "systemd 服务启动失败；请检查上方日志或运行 journalctl -u ${SERVICE_NAME} -e。"
fi
sleep 2
if ! systemctl is-active --quiet "${SERVICE_NAME}.service"; then
    journalctl -u "${SERVICE_NAME}.service" -n 60 --no-pager >&2 || true
    die "服务未能保持运行；请检查日志：journalctl -u ${SERVICE_NAME} -e。"
fi

log '安装完成。'
printf '\n访问地址： http://<服务器 IP>:%s/setup\n' "$PORT"
printf '服务状态： sudo systemctl status %s\n' "$SERVICE_NAME"
printf '服务日志： sudo journalctl -u %s -f\n' "$SERVICE_NAME"
printf '配置文件： %s\n' "$ENV_FILE"
printf '持久化数据： %s\n' "$DATA_DIR"
printf '提醒：脚本不会修改防火墙；请自行开放端口，或配置 HTTPS 反向代理。\n'
