#!/usr/bin/env bash
# Rootless installer for PaaS/SSH environments without systemd or sudo.
set -Eeuo pipefail

log() { printf '[webdisk-paas-install] %s\n' "$*"; }
die() { printf '[webdisk-paas-install] ERROR: %s\n' "$*" >&2; exit 1; }

[[ "$(uname -s)" == Linux ]] || die '此安装脚本仅支持 Linux。'
[[ ! -f /etc/alpine-release ]] || die 'Alpine/musl 暂不支持此脚本；请使用 glibc Linux。'
[[ "$(id -u)" != 0 ]] || die '此脚本用于无 root 权限的 PaaS 账户；若有 root 和 systemd，请使用 install-node.sh。'
[[ -n "${HOME:-}" && -d "$HOME" ]] || die '当前账户缺少可用的 HOME 目录。'
for command_name in tar realpath; do
    command -v "$command_name" >/dev/null 2>&1 || die "缺少 $command_name。"
done

normalize_path() {
    local input="$1" base="$2" result
    [[ -n "$input" ]] || die '安装路径不能为空。'
    if [[ "$input" != /* ]]; then input="$base/$input"; fi
    result="$(realpath -m -- "$input")" || die "无法解析路径：$input"
    [[ "$result" != / && "$result" =~ ^/[A-Za-z0-9._/+:-]+$ ]] \
        || die "路径必须是非根目录的绝对路径，且不能含空格或特殊字符：$result"
    printf '%s\n' "$result"
}

is_same_or_child() { [[ "$1" == "$2" || "$1" == "$2/"* ]]; }
paths_overlap() { is_same_or_child "$1" "$2" || is_same_or_child "$2" "$1"; }

CUSTOM_DB_PATH="${NODE_DB_PATH:-}"
CUSTOM_STORAGE_ROOT="${NODE_STORAGE_ROOT:-}"
INSTALL_DIR="$(normalize_path "${INSTALL_DIR:-$HOME/webdisk}" "$HOME")"
DATA_DIR="$(normalize_path "${NODE_DATA_DIR:-${DATA_DIR:-$HOME/.local/share/webdisk}}" "$HOME")"
STORAGE_ROOT="$(normalize_path "${NODE_STORAGE_ROOT:-$DATA_DIR/storage}" "$DATA_DIR")"
DB_PATH="$(normalize_path "${NODE_DB_PATH:-$DATA_DIR/webdisk.sqlite}" "$DATA_DIR")"
DB_PARENT="$(dirname -- "$DB_PATH")"
ASSETS_DIR="$(normalize_path "${NODE_ASSETS_DIR:-$INSTALL_DIR/public}" "$INSTALL_DIR")"
NODE_INSTALL_ROOT="$(normalize_path "${NODE_INSTALL_ROOT:-$HOME/.local/opt/webdisk-node}" "$HOME")"
for path in "$DATA_DIR" "$STORAGE_ROOT" "$DB_PARENT" "$NODE_INSTALL_ROOT"; do
    paths_overlap "$INSTALL_DIR" "$path" && die "程序目录不能与数据或 Node.js 运行时目录重叠：$INSTALL_DIR / $path"
done
for path in "$DATA_DIR" "$STORAGE_ROOT" "$DB_PARENT"; do
    paths_overlap "$NODE_INSTALL_ROOT" "$path" && die "Node.js 运行时目录不能与数据目录重叠：$NODE_INSTALL_ROOT / $path"
done
[[ ! -L "$DB_PATH" && ( ! -e "$DB_PATH" || -f "$DB_PATH" ) ]] \
    || die "NODE_DB_PATH 必须是普通文件，不能是目录或符号链接：$DB_PATH"

INSTALL_DIR_HAS_APP=false
if [[ -e "$INSTALL_DIR" ]]; then
    [[ -d "$INSTALL_DIR" ]] || die "安装路径已存在且不是目录：$INSTALL_DIR"
    shopt -s nullglob dotglob
    existing_entries=("$INSTALL_DIR"/*)
    if ((${#existing_entries[@]} > 0)); then
        if [[ ! -f "$INSTALL_DIR/package.json" || ! -f "$INSTALL_DIR/src/node/server.js" || ! -d "$INSTALL_DIR/public" ]]; then
            die "$INSTALL_DIR 非空且不是 Webdisk 源码；请使用其他 INSTALL_DIR。"
        fi
        INSTALL_DIR_HAS_APP=true
        log "复用已有 Webdisk 源码：$INSTALL_DIR"
    fi
fi

TMP_DIR="$(mktemp -d)"
NODE_STAGING_DIR=''
remove_tree() {
    local path="$1" attempt
    for attempt in 1 2 3; do
        rm -rf -- "$path" 2>/dev/null || true
        [[ ! -e "$path" ]] && return 0
        sleep 1
    done
    return 1
}
cleanup() {
    [[ -z "$NODE_STAGING_DIR" ]] || remove_tree "$NODE_STAGING_DIR" || true
    remove_tree "$TMP_DIR" || log "警告：临时目录未能完全清理：$TMP_DIR"
}
trap cleanup EXIT

SOURCE_DIR=''
if [[ "$INSTALL_DIR_HAS_APP" == true ]]; then
    # The app will be reused below, so don't download and unpack a duplicate source tree.
    SOURCE_DIR="$INSTALL_DIR"
else
    SCRIPT_SOURCE="${BASH_SOURCE[0]:-}"
    if [[ -n "$SCRIPT_SOURCE" && -f "$SCRIPT_SOURCE" ]]; then
        SCRIPT_DIR="$(cd -- "$(dirname -- "$SCRIPT_SOURCE")" && pwd -P)"
        CANDIDATE_SOURCE="$(cd -- "$SCRIPT_DIR/.." && pwd -P)"
        if [[ -f "$CANDIDATE_SOURCE/package.json" && -f "$CANDIDATE_SOURCE/src/node/server.js" ]]; then
            SOURCE_DIR="$CANDIDATE_SOURCE"
        fi
    fi
    if [[ -z "$SOURCE_DIR" ]]; then
        command -v curl >/dev/null 2>&1 || die '缺少 curl。'
        log '正在下载 Webdisk 源码…'
        curl --fail --silent --show-error --location --retry 3 \
            'https://codeload.github.com/Limkco/webdisk/tar.gz/refs/heads/main' \
            --output "$TMP_DIR/webdisk.tar.gz"
        mkdir -p "$TMP_DIR/source"
        tar -xzf "$TMP_DIR/webdisk.tar.gz" --strip-components=1 -C "$TMP_DIR/source"
        rm -f -- "$TMP_DIR/webdisk.tar.gz"
        SOURCE_DIR="$TMP_DIR/source"
    fi
fi
[[ -f "$SOURCE_DIR/package.json" && -f "$SOURCE_DIR/src/node/server.js" ]] || die '源码不完整，缺少 Node.js 自托管服务。'

node_version_supported() {
    "$1" -e 'const [major, minor] = process.versions.node.split(".").map(Number); process.exit(major > 22 || (major === 22 && minor >= 13) ? 0 : 1)' \
        >/dev/null 2>&1
}

npm_version_supported() {
    local version major
    version="$("$1" --version 2>/dev/null)" || return 1
    major="${version%%.*}"
    [[ "$major" =~ ^[0-9]+$ ]] && (( major >= 7 ))
}

NODE_BIN="$(command -v node 2>/dev/null || true)"
NPM_BIN="$(command -v npm 2>/dev/null || true)"
if [[ -n "$NODE_BIN" && -n "$NPM_BIN" ]] \
    && node_version_supported "$NODE_BIN" && npm_version_supported "$NPM_BIN"; then
    NODE_VERSION="$("$NODE_BIN" -p 'process.versions.node')"
    log "使用 PaaS 提供的 Node.js $NODE_VERSION。"
else
    case "$(uname -m)" in
        x86_64|amd64) NODE_ARCH='x64' ;;
        aarch64|arm64) NODE_ARCH='arm64' ;;
        armv7l) NODE_ARCH='armv7l' ;;
        *) die "暂不支持此 CPU 架构：$(uname -m)（支持 x86_64、aarch64/arm64、armv7l）。" ;;
    esac
    for command_name in curl sha256sum awk; do
        command -v "$command_name" >/dev/null 2>&1 || die "缺少 $command_name，无法验证或下载 Node.js。"
    done
    command -v xz >/dev/null 2>&1 || die '当前 Node.js 版本低于 22.13，且系统没有 xz；请在 PaaS 面板选择 Node.js 22.13+ 运行时，或联系平台安装 xz。'

    log 'PaaS 未提供 Node.js 22.13+，正在安装用户目录中的 Node.js 22…'
    if ! curl --fail --silent --show-error --location --retry 3 \
        'https://nodejs.org/dist/latest-v22.x/SHASUMS256.txt' \
        --output "$TMP_DIR/SHASUMS256.txt"; then
        die '无法下载 Node.js 校验清单；请检查网络连接和 PaaS 磁盘配额。'
    fi
    NODE_ARCHIVE="$(awk -v arch="$NODE_ARCH" '$2 ~ ("^node-v22\\.[0-9]+\\.[0-9]+-linux-" arch "\\.tar\\.xz$") { print $2; exit }' "$TMP_DIR/SHASUMS256.txt")"
    [[ -n "$NODE_ARCHIVE" ]] || die "Node.js 官方清单中没有 linux-$NODE_ARCH 安装包。"
    NODE_SHA256="$(awk -v file="$NODE_ARCHIVE" '$2 == file { print $1; exit }' "$TMP_DIR/SHASUMS256.txt")"
    [[ "$NODE_SHA256" =~ ^[A-Fa-f0-9]{64}$ ]] || die "无法读取 $NODE_ARCHIVE 的 SHA-256 校验值。"
    rm -f -- "$TMP_DIR/SHASUMS256.txt"
    NODE_VERSION="${NODE_ARCHIVE#node-v}"
    NODE_VERSION="${NODE_VERSION%%-linux-*}"
    NODE_PREFIX="node-v${NODE_VERSION}-linux-${NODE_ARCH}"
    NODE_HOME="$NODE_INSTALL_ROOT/v${NODE_VERSION}-linux-${NODE_ARCH}"
    NODE_BIN="$NODE_HOME/bin/node"
    BUNDLED_NPM_BIN="$NODE_HOME/bin/npm"
    SYSTEM_NPM_BIN="$NPM_BIN"
    if [[ -n "$SYSTEM_NPM_BIN" ]] && ! npm_version_supported "$SYSTEM_NPM_BIN"; then
        SYSTEM_NPM_BIN=''
    fi

    NEED_NODE_INSTALL=false
    [[ -x "$NODE_BIN" ]] || NEED_NODE_INSTALL=true
    if [[ -z "$SYSTEM_NPM_BIN" && ! -x "$BUNDLED_NPM_BIN" ]]; then
        NEED_NODE_INSTALL=true
    fi
    if [[ "$NEED_NODE_INSTALL" == true ]]; then
        [[ ! -e "$NODE_HOME" ]] || die "Node.js 目标路径已存在但不完整：$NODE_HOME"
        if ! curl --fail --silent --show-error --location --retry 3 \
            "https://nodejs.org/dist/latest-v22.x/$NODE_ARCHIVE" \
            --output "$TMP_DIR/$NODE_ARCHIVE"; then
            die '无法下载 Node.js 安装包；请检查网络连接和 PaaS 磁盘配额。'
        fi
        printf '%s  %s\n' "$NODE_SHA256" "$TMP_DIR/$NODE_ARCHIVE" | sha256sum --check --status \
            || die 'Node.js 安装包 SHA-256 校验失败。'

        mkdir -p "$NODE_INSTALL_ROOT" \
            || die "无法创建 Node.js 运行时目录：$NODE_INSTALL_ROOT；请检查 PaaS 磁盘配额。"
        NODE_STAGING_DIR="$(mktemp -d "$NODE_INSTALL_ROOT/.webdisk-node-install.XXXXXX")" \
            || die "无法创建 Node.js 临时目录：$NODE_INSTALL_ROOT；请检查 PaaS 磁盘配额。"
        if [[ -n "$SYSTEM_NPM_BIN" ]]; then
            if ! tar -xJf "$TMP_DIR/$NODE_ARCHIVE" -C "$NODE_STAGING_DIR" --strip-components=1 \
                "$NODE_PREFIX/bin/node"; then
                die 'Node.js 精简运行时解压失败；请检查 PaaS 磁盘配额，或在面板选择 Node.js 22.13+。'
            fi
        else
            if ! tar -xJf "$TMP_DIR/$NODE_ARCHIVE" -C "$NODE_STAGING_DIR" --strip-components=1 \
                "$NODE_PREFIX/bin/node" "$NODE_PREFIX/bin/npm" "$NODE_PREFIX/lib/node_modules/npm"; then
                die 'Node.js 精简运行时解压失败；请检查 PaaS 磁盘配额，或在面板选择 Node.js 22.13+。'
            fi
        fi
        [[ -x "$NODE_STAGING_DIR/bin/node" ]] || die 'Node.js 安装包中缺少运行时可执行文件。'
        if [[ -z "$SYSTEM_NPM_BIN" ]]; then
            [[ -x "$NODE_STAGING_DIR/bin/npm" ]] || die 'Node.js 安装包中缺少 npm。'
        fi
        rm -f -- "$TMP_DIR/$NODE_ARCHIVE"
        mv -- "$NODE_STAGING_DIR" "$NODE_HOME"
        NODE_STAGING_DIR=''
    fi

    NODE_BIN="$NODE_HOME/bin/node"
    if [[ -n "$SYSTEM_NPM_BIN" ]]; then
        NPM_BIN="$SYSTEM_NPM_BIN"
    else
        NPM_BIN="$BUNDLED_NPM_BIN"
    fi
    [[ -x "$NPM_BIN" ]] || die '找不到可执行的 npm；请在 PaaS 面板选择 Node.js 22.13+ 运行时。'
    [[ "$("$NODE_BIN" -p 'process.versions.node')" == "$NODE_VERSION" ]] || die 'Node.js 版本校验失败。'
fi

mkdir -p "$INSTALL_DIR" "$DATA_DIR" "$STORAGE_ROOT" "$DB_PARENT"
if [[ "$INSTALL_DIR_HAS_APP" == false ]]; then
    tar -C "$SOURCE_DIR" \
        --exclude='.git' --exclude='node_modules' --exclude='data' --exclude='.wrangler' \
        --exclude='coverage' --exclude='dist' --exclude='out' \
        -cf - . | tar -C "$INSTALL_DIR" -xf -
fi
[[ -d "$ASSETS_DIR" ]] || die "静态资源目录不存在：$ASSETS_DIR"

log '正在安装生产依赖…'
# Isolate the cache and serialize registry fetches; both help on quota-limited PaaS filesystems.
NPM_CACHE_DIR="$TMP_DIR/npm-cache"
NPM_INSTALL_SUCCEEDED=false
for attempt in 1 2; do
    if (
        cd -- "$INSTALL_DIR"
        PATH="$(dirname -- "$NODE_BIN"):$PATH" "$NPM_BIN" install \
            --omit=dev --no-audit --no-fund --maxsockets=1 --cache "$NPM_CACHE_DIR"
    ); then
        NPM_INSTALL_SUCCEEDED=true
        break
    fi
    if (( attempt == 1 )); then
        log 'npm 安装遇到临时错误，正在清理临时缓存并重试一次…'
        remove_tree "$NPM_CACHE_DIR" || true
        NPM_CACHE_DIR="$TMP_DIR/npm-cache-retry"
    fi
done
[[ "$NPM_INSTALL_SUCCEEDED" == true ]] \
    || die 'npm 生产依赖安装失败；请确认磁盘配额可用，并确保没有其他安装进程同时修改此安装目录。'
remove_tree "$NPM_CACHE_DIR" || log "警告：npm 临时缓存未能完全清理：$NPM_CACHE_DIR"

RUNNER="$INSTALL_DIR/start-webdisk.sh"
{
    cat <<EOF
#!/usr/bin/env bash
set -Eeuo pipefail
export HOST="\${HOST:-0.0.0.0}"
export PORT="\${PORT:-8100}"
export NODE_DATA_DIR="\${NODE_DATA_DIR:-$DATA_DIR}"
export NODE_ASSETS_DIR="\${NODE_ASSETS_DIR:-$ASSETS_DIR}"
export NODE_SCHEDULE_INTERVAL_MS="\${NODE_SCHEDULE_INTERVAL_MS:-3600000}"
export NODE_TRUST_PROXY="\${NODE_TRUST_PROXY:-false}"
EOF
    if [[ -n "$CUSTOM_DB_PATH" ]]; then
        printf 'export NODE_DB_PATH="${NODE_DB_PATH:-%s}"\n' "$DB_PATH"
    else
        printf 'export NODE_DB_PATH="${NODE_DB_PATH:-$NODE_DATA_DIR/webdisk.sqlite}"\n'
    fi
    if [[ -n "$CUSTOM_STORAGE_ROOT" ]]; then
        printf 'export NODE_STORAGE_ROOT="${NODE_STORAGE_ROOT:-%s}"\n' "$STORAGE_ROOT"
    else
        printf 'export NODE_STORAGE_ROOT="${NODE_STORAGE_ROOT:-$NODE_DATA_DIR/storage}"\n'
    fi
    printf 'exec %q %q\n' "$NODE_BIN" "$INSTALL_DIR/src/node/server.js"
} > "$RUNNER"
chmod 0755 "$RUNNER"

log '安装完成。'
printf '\nPaaS 启动命令： %s\n' "$RUNNER"
printf '请在平台设置此启动命令，并将 Web 服务端口绑定到平台提供的 PORT 环境变量。\n'
printf '默认数据目录： %s\n' "$DATA_DIR"
printf '如平台提供持久化磁盘，请将 NODE_DATA_DIR 设置为挂载路径，并确保当前用户可写。\n'
printf '首次启动后访问平台分配的 URL/setup 初始化管理员。\n'
