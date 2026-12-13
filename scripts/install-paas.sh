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
INSTALL_DIR_ALLOW_NONEMPTY="${INSTALL_DIR_ALLOW_NONEMPTY:-true}"
[[ "$INSTALL_DIR_ALLOW_NONEMPTY" == true || "$INSTALL_DIR_ALLOW_NONEMPTY" == false ]] \
    || die 'INSTALL_DIR_ALLOW_NONEMPTY 只能设为 true 或 false。'
CURRENT_DIR="$(pwd -P)" || die '无法读取当前工作目录。'
INSTALL_DIR="$(normalize_path "${INSTALL_DIR:-$CURRENT_DIR}" "$HOME")"
RUNNER_PATH="$INSTALL_DIR/start-webdisk.sh"
[[ ! -L "$RUNNER_PATH" ]] || die "启动脚本不能是符号链接：$RUNNER_PATH"

runner_default() {
    local name="$1" line prefix value
    [[ -f "$RUNNER_PATH" && ! -L "$RUNNER_PATH" ]] || return 1
    printf -v prefix 'export %s="${%s:-' "$name" "$name"
    while IFS= read -r line; do
        [[ "$line" == "$prefix"* ]] || continue
        value="${line#"$prefix"}"
        [[ ${#value} -ge 2 && "${value: -2}" == "}\"" ]] || return 1
        value="${value:0:${#value}-2}"
        [[ "$value" =~ ^/[A-Za-z0-9._/+:-]+$ ]] || return 1
        printf '%s\n' "$value"
        return 0
    done < "$RUNNER_PATH"
    return 1
}

RUNNER_DATA_DIR=''
RUNNER_STORAGE_ROOT=''
RUNNER_DB_PATH=''
RUNNER_ASSETS_DIR=''
if [[ -f "$INSTALL_DIR/package.json" && -f "$INSTALL_DIR/src/node/server.js" \
    && -d "$INSTALL_DIR/public" && -f "$RUNNER_PATH" && ! -L "$RUNNER_PATH" ]]; then
    RUNNER_DATA_DIR="$(runner_default NODE_DATA_DIR || true)"
    RUNNER_STORAGE_ROOT="$(runner_default NODE_STORAGE_ROOT || true)"
    RUNNER_DB_PATH="$(runner_default NODE_DB_PATH || true)"
    RUNNER_ASSETS_DIR="$(runner_default NODE_ASSETS_DIR || true)"
fi
[[ -n "$CUSTOM_STORAGE_ROOT" || -z "$RUNNER_STORAGE_ROOT" ]] || CUSTOM_STORAGE_ROOT="$RUNNER_STORAGE_ROOT"
[[ -n "$CUSTOM_DB_PATH" || -z "$RUNNER_DB_PATH" ]] || CUSTOM_DB_PATH="$RUNNER_DB_PATH"

DATA_DIR_DEFAULT="$INSTALL_DIR/data"
[[ -z "$RUNNER_DATA_DIR" ]] || DATA_DIR_DEFAULT="$RUNNER_DATA_DIR"
DATA_DIR="$(normalize_path "${NODE_DATA_DIR:-${DATA_DIR:-$DATA_DIR_DEFAULT}}" "$HOME")"
STORAGE_ROOT_DEFAULT="$DATA_DIR/storage"
[[ -z "$RUNNER_STORAGE_ROOT" ]] || STORAGE_ROOT_DEFAULT="$RUNNER_STORAGE_ROOT"
STORAGE_ROOT="$(normalize_path "${NODE_STORAGE_ROOT:-$STORAGE_ROOT_DEFAULT}" "$DATA_DIR")"
DB_PATH_DEFAULT="$DATA_DIR/webdisk.sqlite"
[[ -z "$RUNNER_DB_PATH" ]] || DB_PATH_DEFAULT="$RUNNER_DB_PATH"
DB_PATH="$(normalize_path "${NODE_DB_PATH:-$DB_PATH_DEFAULT}" "$DATA_DIR")"
DB_PARENT="$(dirname -- "$DB_PATH")"
ASSETS_DIR_DEFAULT="$INSTALL_DIR/public"
[[ -z "$RUNNER_ASSETS_DIR" ]] || ASSETS_DIR_DEFAULT="$RUNNER_ASSETS_DIR"
ASSETS_DIR="$(normalize_path "${NODE_ASSETS_DIR:-$ASSETS_DIR_DEFAULT}" "$INSTALL_DIR")"
DEFAULT_NODE_INSTALL_ROOT="$(normalize_path "$HOME/.local/opt/webdisk-node" "$HOME")"
NODE_INSTALL_ROOT="$(normalize_path "${NODE_INSTALL_ROOT:-$DEFAULT_NODE_INSTALL_ROOT}" "$HOME")"
ALLOW_COLOCATED_DATA=false
if is_same_or_child "$DATA_DIR" "$INSTALL_DIR"; then
    ALLOW_COLOCATED_DATA=true
fi
for path in "$DATA_DIR" "$STORAGE_ROOT" "$DB_PARENT"; do
    if paths_overlap "$INSTALL_DIR" "$path"; then
        [[ "$ALLOW_COLOCATED_DATA" == true ]] && is_same_or_child "$path" "$INSTALL_DIR" \
            || die "程序目录与数据目录存在不安全重叠；请将 NODE_DATA_DIR 设为 INSTALL_DIR 或其子目录，或使用完全不重叠的目录：$INSTALL_DIR / $path"
    fi
done
if paths_overlap "$INSTALL_DIR" "$NODE_INSTALL_ROOT"; then
    [[ "$NODE_INSTALL_ROOT" == "$DEFAULT_NODE_INSTALL_ROOT" \
        && "$NODE_INSTALL_ROOT" != "$INSTALL_DIR" ]] \
        && is_same_or_child "$NODE_INSTALL_ROOT" "$INSTALL_DIR" \
        || die "Node.js 运行时目录不能是程序目录本身或其父目录；仅允许默认运行时目录作为程序目录的子目录：$INSTALL_DIR / $NODE_INSTALL_ROOT"
fi
if paths_overlap "$NODE_INSTALL_ROOT" "$DATA_DIR"; then
    [[ "$DATA_DIR" == "$INSTALL_DIR" \
        && "$NODE_INSTALL_ROOT" == "$DEFAULT_NODE_INSTALL_ROOT" \
        && "$NODE_INSTALL_ROOT" != "$INSTALL_DIR" ]] \
        && is_same_or_child "$NODE_INSTALL_ROOT" "$INSTALL_DIR" \
        || die "Node.js 运行时目录不能与数据目录重叠：$NODE_INSTALL_ROOT / $DATA_DIR"
fi
for path in "$STORAGE_ROOT" "$DB_PATH"; do
    paths_overlap "$NODE_INSTALL_ROOT" "$path" \
        && die "Node.js 运行时目录不能与存储或数据库路径重叠：$NODE_INSTALL_ROOT / $path"
done
[[ ! -L "$DB_PATH" && ( ! -e "$DB_PATH" || -f "$DB_PATH" ) ]] \
    || die "NODE_DB_PATH 必须是普通文件，不能是目录或符号链接：$DB_PATH"

INSTALL_DIR_HAS_APP=false
INSTALL_DIR_OVERLAY=false
if [[ -e "$INSTALL_DIR" ]]; then
    [[ -d "$INSTALL_DIR" ]] || die "安装路径已存在且不是目录：$INSTALL_DIR"
    shopt -s nullglob dotglob
    existing_entries=("$INSTALL_DIR"/*)
    if ((${#existing_entries[@]} > 0)); then
        if [[ -f "$INSTALL_DIR/package.json" && -f "$INSTALL_DIR/src/node/server.js" && -d "$INSTALL_DIR/public" ]]; then
            INSTALL_DIR_HAS_APP=true
            INSTALL_DIR_OVERLAY=false
            log "复用已有 Webdisk 源码：$INSTALL_DIR"
        elif [[ "$INSTALL_DIR_ALLOW_NONEMPTY" == true ]]; then
            INSTALL_DIR_OVERLAY=true
            log "将在非空目录中安全合并 Webdisk 文件（不会覆盖现有文件）：$INSTALL_DIR"
        else
            die "$INSTALL_DIR 非空且不是 Webdisk 源码；若确认要保留现有内容并合并安装，请显式设置 INSTALL_DIR_ALLOW_NONEMPTY=true。"
        fi
    fi
fi

PREVIOUS_TMPDIR="${TMPDIR:-}"
TEMP_ROOT='/tmp'
if [[ ! -d "$TEMP_ROOT" || ! -w "$TEMP_ROOT" ]]; then
    TEMP_ROOT="${TMPDIR:-$HOME}"
fi
TEMP_ROOT="${TEMP_ROOT%/}"
[[ -n "$TEMP_ROOT" ]] || TEMP_ROOT='/'
export TMPDIR="$TEMP_ROOT"
TMP_TEMPLATE="$TEMP_ROOT/webdisk-paas.XXXXXX"
[[ "$TEMP_ROOT" != / ]] || TMP_TEMPLATE='/webdisk-paas.XXXXXX'

remove_tree() {
    local path="$1" attempt
    for attempt in 1 2 3; do
        rm -rf -- "$path" 2>/dev/null || true
        [[ ! -e "$path" ]] && return 0
        sleep 1
    done
    return 1
}

log '正在清理此前安装留下的缓存和临时文件…'
for stale_temp in "$TEMP_ROOT"/webdisk-paas.*; do
    [[ -d "$stale_temp" && -O "$stale_temp" ]] || continue
    if [[ -f "$stale_temp/.install-pid" ]]; then
        stale_pid=''
        IFS= read -r stale_pid < "$stale_temp/.install-pid" || true
        if [[ "$stale_pid" =~ ^[0-9]+$ ]] && kill -0 "$stale_pid" 2>/dev/null; then
            die "检测到另一个 PaaS 安装仍在运行（PID $stale_pid）；请等待它结束后再重试。"
        fi
    fi
    remove_tree "$stale_temp" || die "无法清理旧临时目录：$stale_temp"
done
if [[ -n "$PREVIOUS_TMPDIR" && "$PREVIOUS_TMPDIR" != "$TEMP_ROOT" && -d "$PREVIOUS_TMPDIR" ]]; then
    for stale_temp in "$PREVIOUS_TMPDIR"/tmp.*; do
        [[ -d "$stale_temp" && -O "$stale_temp" ]] || continue
        if [[ -d "$stale_temp/npm-cache" || -d "$stale_temp/npm-cache-retry" ]]; then
            remove_tree "$stale_temp" || die "无法清理旧 npm 临时目录：$stale_temp"
        fi
    done
fi
for stale_stage in "$NODE_INSTALL_ROOT"/.webdisk-node-install.*; do
    [[ -d "$stale_stage" && -O "$stale_stage" ]] || continue
    if [[ -f "$stale_stage/.install-pid" ]]; then
        stale_pid=''
        IFS= read -r stale_pid < "$stale_stage/.install-pid" || true
        if [[ "$stale_pid" =~ ^[0-9]+$ ]] && kill -0 "$stale_pid" 2>/dev/null; then
            die "检测到另一个 Node.js 安装仍在运行（PID $stale_pid）；请等待它结束后再重试。"
        fi
    fi
    remove_tree "$stale_stage" || die "无法清理旧 Node.js 临时目录：$stale_stage"
done
if [[ -e "$HOME/.npm/_cacache" || -L "$HOME/.npm/_cacache" ]]; then
    if [[ -O "$HOME/.npm/_cacache" ]]; then
        remove_tree "$HOME/.npm/_cacache" || die "无法清理旧 npm 缓存：$HOME/.npm/_cacache"
    else
        log "跳过非当前账户拥有的 npm 缓存：$HOME/.npm/_cacache"
    fi
fi

TMP_DIR="$(mktemp -d "$TMP_TEMPLATE")" || die "无法在临时目录中创建安装工作区：$TEMP_ROOT"
printf '%s\n' "$$" > "$TMP_DIR/.install-pid"
NODE_STAGING_DIR=''
cleanup() {
    [[ -z "$NODE_STAGING_DIR" ]] || remove_tree "$NODE_STAGING_DIR" || true
    [[ -z "$TMP_DIR" ]] || remove_tree "$TMP_DIR" || log "警告：临时目录未能完全清理：$TMP_DIR"
}
trap cleanup EXIT

SOURCE_DIR=''
SCRIPT_SOURCE="${BASH_SOURCE[0]:-}"
if [[ -n "$SCRIPT_SOURCE" && -f "$SCRIPT_SOURCE" ]]; then
    SCRIPT_DIR="$(cd -- "$(dirname -- "$SCRIPT_SOURCE")" && pwd -P)"
    CANDIDATE_SOURCE="$(cd -- "$SCRIPT_DIR/.." && pwd -P)"
    if [[ -f "$CANDIDATE_SOURCE/package.json" && -f "$CANDIDATE_SOURCE/src/node/server.js" && -d "$CANDIDATE_SOURCE/public" ]]; then
        SOURCE_DIR="$CANDIDATE_SOURCE"
    fi
fi

if [[ "$INSTALL_DIR_HAS_APP" == true ]]; then
    log '更新前请先在 PaaS 面板停止正在运行的应用；安装器不会自动停止该进程。'
    if [[ -n "$SOURCE_DIR" && "$SOURCE_DIR" != "$INSTALL_DIR" ]]; then
        log "将使用本地源码更新已有安装：$SOURCE_DIR"
    else
        SOURCE_DIR=''
        command -v curl >/dev/null 2>&1 || die '缺少 curl。'
        log '检测到已有 Webdisk 安装，正在下载 main 最新源码以更新程序…'
        curl --fail --silent --show-error --location --retry 3 \
            'https://codeload.github.com/Limkco/webdisk/tar.gz/refs/heads/main' \
            --output "$TMP_DIR/webdisk.tar.gz"
        mkdir -p "$TMP_DIR/source"
        tar -xzf "$TMP_DIR/webdisk.tar.gz" --strip-components=1 -C "$TMP_DIR/source"
        rm -f -- "$TMP_DIR/webdisk.tar.gz"
        SOURCE_DIR="$TMP_DIR/source"
    fi
else
    if [[ -z "$SOURCE_DIR" && "$INSTALL_DIR_OVERLAY" == true ]]; then
        for CANDIDATE_SOURCE in "$HOME/webdisk" "$INSTALL_DIR/webdisk"; do
            [[ -d "$CANDIDATE_SOURCE" && "$CANDIDATE_SOURCE" != "$INSTALL_DIR" ]] || continue
            if [[ -f "$CANDIDATE_SOURCE/package.json" && -f "$CANDIDATE_SOURCE/src/node/server.js" && -d "$CANDIDATE_SOURCE/public" ]]; then
                SOURCE_DIR="$CANDIDATE_SOURCE"
                log "复用现有源码目录：$SOURCE_DIR"
                break
            fi
        done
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
[[ -f "$SOURCE_DIR/package.json" && -f "$SOURCE_DIR/src/node/server.js" && -d "$SOURCE_DIR/public" ]] \
    || die '源码不完整，缺少 Node.js 自托管服务或静态资源。'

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
        printf '%s\n' "$$" > "$NODE_STAGING_DIR/.install-pid"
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
        rm -f -- "$NODE_STAGING_DIR/.install-pid"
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

check_overlay_conflicts() {
    command -v find >/dev/null 2>&1 || die '合并安装到非空目录需要 find；请改用空目录或联系平台安装 find。'
    local reserved_path
    for reserved_path in node_modules package-lock.json npm-shrinkwrap.json start-webdisk.sh; do
        [[ ! -e "$INSTALL_DIR/$reserved_path" && ! -L "$INSTALL_DIR/$reserved_path" ]] \
            || die "目标目录已有安装器需要管理的路径；为保护现有内容，已停止且不会覆盖：$INSTALL_DIR/$reserved_path"
    done
    local source_file relative destination parent
    while IFS= read -r -d '' source_file; do
        relative="${source_file#"$SOURCE_DIR"/}"
        destination="$INSTALL_DIR/$relative"
        if [[ "$relative" == .gitignore && ( -f "$destination" || -L "$destination" ) ]]; then
            continue
        fi
        [[ ! -e "$destination" && ! -L "$destination" ]] \
            || die "目标目录已有同名文件；为保护现有内容，已停止且不会覆盖：$destination"
        parent="$(dirname -- "$destination")"
        while [[ "$parent" != "$INSTALL_DIR" ]]; do
            [[ "$parent" == "$INSTALL_DIR/"* ]] || break
            [[ ! -e "$parent" || -d "$parent" ]] \
                || die "目标路径的父级不是目录；为保护现有内容，已停止：$parent"
            parent="$(dirname -- "$parent")"
        done
    done < <(
        find "$SOURCE_DIR" \
            \( -name .git -o -name node_modules -o -name data -o -name .wrangler \
                -o -name coverage -o -name dist -o -name out -o -name tests \
                -o -name start-webdisk.sh \) -prune -o \
            \( -type f -o -type l \) -print0
    )
}

list_existing_overwrites() {
    local source_root="$1" destination_root="$2" scope="$3"
    local source_file relative destination quoted_path count=0

    while IFS= read -r -d '' source_file; do
        relative="${source_file#"$source_root"/}"
        if [[ "$scope" == application ]] && [[ -e "$INSTALL_DIR/.gitignore" || -L "$INSTALL_DIR/.gitignore" ]]; then
            [[ "${relative##*/}" != .gitignore ]] || continue
        fi
        destination="$destination_root/$relative"
        [[ -e "$destination" || -L "$destination" ]] || continue
        printf -v quoted_path '%q' "$destination"
        log "  覆盖：$quoted_path"
        count=$((count + 1))
    done < <(
        if [[ "$scope" == application ]]; then
            find "$source_root" \( -name .git -o -name node_modules -o -name data -o -name .wrangler -o -name coverage -o -name dist -o -name out -o -name tests -o -name logs -o -name start-webdisk.sh \) -prune -o \( -type f -o -type l \) -print0
        else
            find "$source_root" \( -type f -o -type l \) -print0
        fi
    )

    if (( count == 0 )); then
        log '  （没有已存在的同名文件）'
    fi
    log "  共 $count 个已存在路径将被覆盖。"
}

if [[ "$INSTALL_DIR_HAS_APP" == false && "$INSTALL_DIR_OVERLAY" == true ]]; then
    check_overlay_conflicts
fi
mkdir -p "$INSTALL_DIR" "$DATA_DIR" "$STORAGE_ROOT" "$DB_PARENT"
if [[ "$INSTALL_DIR_HAS_APP" == true ]]; then
    log '正在更新已有 Webdisk 源码（保留数据、日志及无冲突的其他文件）…'
    if [[ "$SOURCE_DIR" != "$INSTALL_DIR" ]]; then
        log '以下现有程序文件将被源码更新覆盖（新增文件不列出）：'
        list_existing_overwrites "$SOURCE_DIR" "$INSTALL_DIR" application
        update_excludes=(
            --exclude='.git' --exclude='node_modules' --exclude='data' --exclude='.wrangler'
            --exclude='coverage' --exclude='dist' --exclude='out' --exclude='tests'
            --exclude='logs' --exclude='start-webdisk.sh'
        )
        if [[ -e "$INSTALL_DIR/.gitignore" || -L "$INSTALL_DIR/.gitignore" ]]; then
            update_excludes+=(--exclude='.gitignore')
        fi
        # Some PaaS volumes allow writes but deny utime on the destination root; --touch skips archive timestamp restoration.
        tar -C "$SOURCE_DIR" "${update_excludes[@]}" -cf - . \
            | tar --overwrite --touch -C "$INSTALL_DIR" -xf -
    else
        log '源码目录与安装目录相同，跳过程序文件覆盖。'
    fi
    if [[ "$ASSETS_DIR" != "$INSTALL_DIR/public" ]]; then
        log '以下外置静态资源文件将被更新覆盖（新增文件不列出）：'
        list_existing_overwrites "$SOURCE_DIR/public" "$ASSETS_DIR" assets
        mkdir -p "$ASSETS_DIR"
        tar -C "$SOURCE_DIR/public" -cf - . | tar --overwrite --touch -C "$ASSETS_DIR" -xf -
    fi
    log '以上清单列出源码/静态资源复制阶段会替换的已有路径；后续 npm install 还会更新 node_modules 依赖。'
elif [[ "$INSTALL_DIR_OVERLAY" == true ]]; then
    overlay_excludes=(
        --exclude='.git' --exclude='node_modules' --exclude='data' --exclude='.wrangler'
        --exclude='coverage' --exclude='dist' --exclude='out' --exclude='tests'
        --exclude='start-webdisk.sh'
    )
    if [[ -e "$INSTALL_DIR/.gitignore" || -L "$INSTALL_DIR/.gitignore" ]]; then
        overlay_excludes+=(--exclude='.gitignore')
    fi
    tar -C "$SOURCE_DIR" "${overlay_excludes[@]}" -cf - . \
        | tar --keep-old-files -C "$INSTALL_DIR" -xf -
else
    tar -C "$SOURCE_DIR" \
        --exclude='.git' --exclude='node_modules' --exclude='data' --exclude='.wrangler' \
        --exclude='coverage' --exclude='dist' --exclude='out' --exclude='tests' \
        --exclude='start-webdisk.sh' -cf - . \
        | tar -C "$INSTALL_DIR" -xf -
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
    || die 'npm 生产依赖安装失败；若日志含 errno -122，通常是账户/目录配额限制（df 显示的是文件系统总空间），请检查 PaaS 配额。'
remove_tree "$NPM_CACHE_DIR" || log "警告：npm 临时缓存未能完全清理：$NPM_CACHE_DIR"

RUNNER="$RUNNER_PATH"
if [[ "$INSTALL_DIR_HAS_APP" == true && -f "$RUNNER" ]]; then
    chmod 0755 "$RUNNER"
    log '保留现有 PaaS 启动脚本及其中的端口、数据目录配置。'
else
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
fi

log '安装完成。'
printf '\nPaaS 启动命令： %s\n' "$RUNNER"
printf '请在平台设置此启动命令，并将 Web 服务端口绑定到平台提供的 PORT 环境变量。\n'
printf '程序目录： %s\n数据目录： %s\n' "$INSTALL_DIR" "$DATA_DIR"
printf '请确认数据目录位于持久化磁盘且当前用户可写；未持久化的数据可能在平台重建时丢失。\n'
if [[ "$INSTALL_DIR_HAS_APP" == true ]]; then
    printf '源码和依赖已更新；请在 PaaS 面板重启应用以加载新代码。\n'
else
    printf '首次启动后访问平台分配的 URL/setup 初始化管理员。\n'
fi
