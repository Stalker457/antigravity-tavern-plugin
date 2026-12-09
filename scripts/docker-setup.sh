#!/usr/bin/env bash
# Antigravity Tavern Bridge — NAS Docker 全挂载零污染一键运维脚本
#
# 核心原则：
# - 绝不修改用户原有的 docker-compose.yml 与 config/config.yaml；
# - 所有新增文件 100% 收口在 <ST目录>/agy-bridge/，插件以只读方式挂载进容器；
# - 支持 enable（安装/开启）、disable（暂停并保留登录态）、update（同步升级）、
#   uninstall（彻底无痛卸载零残留）、status（状态巡检）；
# - 零 Node 裸机：宿主机没有 Node.js / 没有预编译 dist/ 时，自动用一次性构建容器
#   编译出插件产物，宿主机不需要安装任何 Node.js；
# - 全新 Docker 宿主机：--init-st 一键初始化官方 SillyTavern 后再无缝叠加桥接。

set -euo pipefail

SCRIPT_NAME="docker-setup.sh"
LOCAL_IMAGE="sillytavern-agy:local"
DEFAULT_BASE_IMAGE="ghcr.io/sillytavern/sillytavern:latest"
DEFAULT_AGY_INSTALL_URL="https://antigravity.google/cli/install.sh"
DEFAULT_REPO_URL="https://github.com/Stalker457/antigravity-tavern-plugin.git"
DEFAULT_ST_PORT="8000"
# 零 Node 宿主机的一次性构建镜像（与包装镜像底座保持同一 Node 大版本）
BUILD_IMAGE="node:24-bookworm-slim"

ACTION="enable"
ACTION_EXPLICIT=0
FORCE_MENU=0
CONTAINER_NAME=""
ST_DIR=""
ORIG_COMPOSE=""
SERVICE_NAME=""
BASE_IMAGE=""
BUNDLE_DIR=""
BUNDLE_URL="${AGY_TAVERN_BUNDLE_URL:-}"
REPO_URL=""
AGY_BIN_SRC=""
PROXY_URL=""
AGY_INSTALL_URL="${AGY_INSTALL_URL:-$DEFAULT_AGY_INSTALL_URL}"
DO_PULL=0
DO_PURGE=0
NON_INTERACTIVE=0
INIT_ST=0
INIT_ST_PORT=""
NEW_ST_INITIALIZED=0
PENDING_TMP_DIRS=()
BUILD_OUT_DIR=""

log() {
  printf '[agy-docker] %s\n' "$*"
}

warn() {
  printf '[agy-docker] [警告] %s\n' "$*" >&2
}

hint() {
  printf '[agy-docker] [提示] %s\n' "$*"
}

die() {
  printf '[agy-docker] [错误] %s\n' "$*" >&2
  exit 1
}

usage() {
  cat <<'EOF'
Antigravity Tavern Bridge — NAS Docker 全挂载一键运维脚本

用法:
  bash docker-setup.sh [命令] [选项]

命令（终端直接运行无参数时自动进入数字交互菜单；非交互默认 enable）:
  menu        打开交互式数字菜单（1~5 一键操作，0 退出）
  enable      安装或开启全挂载 ACP 桥接（构建 Debian+agy 底座并叠加启动，保留原配置）
  disable     按需暂停并切回原官方 SillyTavern 镜像（保留 agy-bridge/home 登录态与账本）
  update      更新插件文件或重建底座镜像并重启（可配 --pull 拉取最新官方酒馆镜像）
  uninstall   彻底无痛卸载：切回原官方镜像、清理空挂载点、删除包装镜像并可选删除 agy-bridge/
  status      查看当前容器底座、插件健康状态、agy 版本与挂载状态

选项:
  --menu                  强制打开交互式数字菜单
  --container <name>      指定酒馆容器名（默认自动探测 sillytavern）
  --st-dir <dir>          指定酒馆宿主机根目录（默认由 docker inspect 自动探测）
  --compose-file <path>   指定原 docker-compose.yml 路径（默认自动探测）
  --service <name>        指定 compose 服务名（默认自动探测，缺省 sillytavern）
  --base-image <image>    指定官方 ST 基础镜像（默认沿用原容器镜像）
  --bundle-dir <dir>      指定编译产物目录（含 st-server-plugin/index.mjs 与 st-ui-extension/*）
  --bundle-url <url>      从远程 URL 下载预构建插件包（.tar.gz / .tgz，内含 st-server-plugin 与 st-ui-extension）
  --repo <url>            指定源码仓库地址：既无 dist/ 又不在源码仓内时，克隆到临时目录并自动编译
  --init-st               未检测到已有酒馆容器且无 docker-compose.yml 时，一键初始化官方 SillyTavern
  --st-port <n>           全新初始化酒馆时映射的宿主机端口（默认 8000，仅初始化时使用）
  --agy-bin <path>        可选：使用本地 Linux agy 二进制文件（离线/内网免下载）
  --proxy <url>           可选：配置 HTTP/HTTPS 代理访问 Google（自动追加 NO_PROXY）
  --pull                  在 enable/update 时先拉取最新基础镜像
  --purge                 配合 uninstall 直接清空 agy-bridge/ 目录（含登录态与账本）
  --non-interactive, -y   非交互模式（不等待终端确认）
  -h, --help              显示本帮助

零基础一键上车示例:
  # 场景 A：全新 Docker 宿主机，连官方酒馆都没有（自动生成官方 compose 并叠加桥接）
  bash docker-setup.sh enable --init-st --st-port 8000 --non-interactive

  # 场景 B：NAS 宿主机完全没有 Node.js，直接 git clone 源码后一键编译 + 安装
  git clone https://github.com/Stalker457/antigravity-tavern-plugin.git
  cd antigravity-tavern-plugin
  bash scripts/docker-setup.sh enable --non-interactive

  # 场景 C：只下载了 docker-setup.sh 单文件（无源码、无 dist/），用远程预构建包安装
  bash docker-setup.sh enable --bundle-url https://example.com/agy-tavern-bundle.tar.gz

  # 场景 D：已有酒馆容器，仅升级插件
  bash scripts/docker-setup.sh update --pull

常用示例:
  bash scripts/docker-setup.sh enable
  bash scripts/docker-setup.sh enable --proxy http://192.168.1.2:7890
  bash agy-bridge/docker-setup.sh disable
  bash agy-bridge/docker-setup.sh uninstall --purge
EOF
}

# 记录退出时仍需要清理的临时目录（trap 兜底，保证中途失败也不留垃圾）
register_tmp_dir() {
  local dir="$1"
  [ -n "$dir" ] || return 0
  PENDING_TMP_DIRS+=("$dir")
}

# 注意：EXIT trap 的最后一条命令若返回非 0 会改写脚本退出码，因此这里恒定 return 0
cleanup_build_workspace() {
  local index=0
  local dir=""
  local count="${#PENDING_TMP_DIRS[@]}"
  while [ "$index" -lt "$count" ]; do
    dir="${PENDING_TMP_DIRS[$index]:-}"
    if [ -n "$dir" ] && [ -d "$dir" ]; then
      rm -rf "$dir" || true
    fi
    index=$((index + 1))
  done
  return 0
}

parse_args() {
  if [ "$#" -gt 0 ]; then
    case "$1" in
      enable|disable|update|uninstall|status)
        ACTION="$1"
        ACTION_EXPLICIT=1
        shift
        ;;
      menu)
        FORCE_MENU=1
        ACTION_EXPLICIT=1
        shift
        ;;
      -h|--help)
        usage
        exit 0
        ;;
    esac
  fi

  while [ "$#" -gt 0 ]; do
    case "$1" in
      --menu)
        FORCE_MENU=1
        ACTION_EXPLICIT=1
        shift
        ;;
      --container)
        [ "$#" -ge 2 ] || die "--container 缺少参数值"
        CONTAINER_NAME="$2"
        shift 2
        ;;
      --st-dir)
        [ "$#" -ge 2 ] || die "--st-dir 缺少参数值"
        ST_DIR="$2"
        shift 2
        ;;
      --compose-file)
        [ "$#" -ge 2 ] || die "--compose-file 缺少参数值"
        ORIG_COMPOSE="$2"
        shift 2
        ;;
      --service)
        [ "$#" -ge 2 ] || die "--service 缺少参数值"
        SERVICE_NAME="$2"
        shift 2
        ;;
      --base-image)
        [ "$#" -ge 2 ] || die "--base-image 缺少参数值"
        BASE_IMAGE="$2"
        shift 2
        ;;
      --bundle-dir)
        [ "$#" -ge 2 ] || die "--bundle-dir 缺少参数值"
        BUNDLE_DIR="$2"
        shift 2
        ;;
      --bundle-url)
        [ "$#" -ge 2 ] || die "--bundle-url 缺少参数值"
        BUNDLE_URL="$2"
        shift 2
        ;;
      --repo)
        [ "$#" -ge 2 ] || die "--repo 缺少参数值"
        REPO_URL="$2"
        shift 2
        ;;
      --init-st)
        INIT_ST=1
        shift
        ;;
      --st-port)
        [ "$#" -ge 2 ] || die "--st-port 缺少参数值"
        INIT_ST_PORT="$2"
        shift 2
        ;;
      --agy-bin)
        [ "$#" -ge 2 ] || die "--agy-bin 缺少参数值"
        AGY_BIN_SRC="$2"
        shift 2
        ;;
      --proxy)
        [ "$#" -ge 2 ] || die "--proxy 缺少参数值"
        PROXY_URL="$2"
        shift 2
        ;;
      --pull)
        DO_PULL=1
        shift
        ;;
      --purge)
        DO_PURGE=1
        shift
        ;;
      --non-interactive|-y)
        NON_INTERACTIVE=1
        shift
        ;;
      -h|--help)
        usage
        exit 0
        ;;
      *)
        die "未知参数：$1（使用 --help 查看用法）"
        ;;
    esac
  done

  if [ -n "$INIT_ST_PORT" ] && ! printf '%s' "$INIT_ST_PORT" | grep -Eq '^[0-9]+$'; then
    die "--st-port 必须是数字端口（当前：$INIT_ST_PORT）"
  fi
}

COMPOSE_CMD=()
UNWRITABLE_HOME_TMP=""
# 飞牛 FnOS / 部分 NAS 的普通 SSH 账号（如 admin）存在 $HOME 目录不存在或无写权限的问题，
# 导致 docker compose --build / buildx 创建 $HOME/.docker 时报 mkdir /home/admin: permission denied。
# 当默认 Docker 配置目录不可写时，自动切到受退出清理保护的临时目录，不污染宿主机也不改写原配置。
ensure_writable_docker_config() {
  local need_fallback=0
  local orig_cfg=""
  if [ -n "${DOCKER_CONFIG:-}" ]; then
    orig_cfg="$DOCKER_CONFIG"
    if ! { [ -d "$orig_cfg" ] && [ -w "$orig_cfg" ]; } && ! mkdir -p "$orig_cfg" 2>/dev/null; then
      need_fallback=1
    fi
  else
    orig_cfg="${HOME:-}/.docker"
    if [ -z "${HOME:-}" ] || { ! { [ -d "$orig_cfg" ] && [ -w "$orig_cfg" ]; } && ! mkdir -p "$orig_cfg" 2>/dev/null; }; then
      need_fallback=1
    fi
  fi

  if [ "$need_fallback" -eq 0 ]; then
    return 0
  fi

  local tmp_docker_cfg=""
  tmp_docker_cfg="$(mktemp -d 2>/dev/null || true)"
  [ -n "$tmp_docker_cfg" ] || return 0
  register_tmp_dir "$tmp_docker_cfg"
  mkdir -p "${tmp_docker_cfg}/buildx" "${tmp_docker_cfg}/xdg-config" "${tmp_docker_cfg}/xdg-cache"
  if [ -n "$orig_cfg" ] && [ -r "${orig_cfg}/config.json" ]; then
    cp -f "${orig_cfg}/config.json" "${tmp_docker_cfg}/config.json" 2>/dev/null || true
  fi
  export DOCKER_CONFIG="$tmp_docker_cfg"
  export BUILDX_CONFIG="${tmp_docker_cfg}/buildx"
  export XDG_CONFIG_HOME="${tmp_docker_cfg}/xdg-config"
  export XDG_CACHE_HOME="${tmp_docker_cfg}/xdg-cache"
  if [ -z "${HOME:-}" ] || [ ! -d "${HOME}" ] || [ ! -w "${HOME}" ]; then
    UNWRITABLE_HOME_TMP="$tmp_docker_cfg"
  fi
  hint "检测到当前账号默认 Docker 配置目录不可写（HOME=${HOME:-未设置}），已临时改用 ${DOCKER_CONFIG} 进行构建。"
}

detect_docker_tools() {
  command -v docker >/dev/null 2>&1 || die "未检测到 docker 命令，请在运行 Docker 的 NAS 宿主机执行本脚本。"
  ensure_writable_docker_config
  if docker compose version >/dev/null 2>&1; then
    COMPOSE_CMD=(docker compose)
  elif command -v docker-compose >/dev/null 2>&1; then
    COMPOSE_CMD=(docker-compose)
  else
    die "未检测到 docker compose（v2）或 docker-compose（v1）。"
  fi
}

check_host_arch() {
  local arch
  arch="$(uname -m 2>/dev/null || echo unknown)"
  case "$arch" in
    x86_64|amd64)
      ;;
    aarch64|arm64)
      warn "检测到当前主机架构为 ${arch}：若官方 agy 安装脚本未提供对应架构二进制，构建可能失败。"
      ;;
    *)
      die "当前架构 (${arch}) 暂不受支持。"
      ;;
  esac
}

CONTAINER_FOUND=0
# 探测宿主机已有的 SillyTavern 容器；找不到时**不直接退出**，交由
# ensure_st_environment 判断是「零污染沿用」还是「--init-st 一键初始化」。
detect_container() {
  CONTAINER_FOUND=0

  if [ -n "${CONTAINER_NAME}" ]; then
    docker inspect "${CONTAINER_NAME}" >/dev/null 2>&1 || die "找不到指定容器：${CONTAINER_NAME}"
    CONTAINER_FOUND=1
    return 0
  fi

  if docker inspect sillytavern >/dev/null 2>&1; then
    CONTAINER_NAME="sillytavern"
    CONTAINER_FOUND=1
    return 0
  fi

  local found
  found="$(docker ps -a --format '{{.Names}}' 2>/dev/null | grep -i 'sillytavern' | head -n 1 || true)"
  if [ -n "$found" ]; then
    CONTAINER_NAME="$found"
    CONTAINER_FOUND=1
    return 0
  fi

  return 0
}

# 判断目录下是否已存在任何形式的 compose 文件
compose_file_exists_in_dir() {
  local dir="${1:-}"
  [ -n "$dir" ] || return 1
  [ -d "$dir" ] || return 1
  if [ -f "${dir}/docker-compose.yml" ] || [ -f "${dir}/compose.yml" ] || [ -f "${dir}/docker-compose.yaml" ]; then
    return 0
  fi
  return 1
}

# 探测「是否已存在官方 SillyTavern Compose 目录」：容器与 compose 文件任一命中即视为既有环境
detect_existing_st_environment() {
  [ "$CONTAINER_FOUND" -eq 1 ] && return 0
  if [ -n "$ORIG_COMPOSE" ] && [ -f "$ORIG_COMPOSE" ]; then
    return 0
  fi
  if [ -n "$ST_DIR" ] && compose_file_exists_in_dir "$ST_DIR"; then
    return 0
  fi
  compose_file_exists_in_dir "$(pwd)" && return 0
  compose_file_exists_in_dir "$(dirname "${BASH_SOURCE[0]}")" && return 0
  compose_file_exists_in_dir "$(dirname "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)")" && return 0
  return 1
}

# 交互询问：是否一键初始化全新官方 SillyTavern（默认 [Y/n]，回车即同意）
ask_init_st_consent() {
  if [ "$NON_INTERACTIVE" -eq 1 ]; then
    return 1
  fi
  if [ ! -t 0 ] && [ "$FORCE_MENU" -eq 0 ]; then
    return 1
  fi
  printf '[agy-docker] 未检测到已有 SillyTavern 容器，是否一键初始化全新官方 SillyTavern 并自动挂载 Antigravity 桥接？[Y/n]: '
  local ans=""
  read -r ans || true
  case "$ans" in
    ''|y|Y|yes|YES) return 0 ;;
    *) return 1 ;;
  esac
}

# 交互询问初始化目录（默认 ./sillytavern 或 --st-dir）
ask_init_st_dir() {
  local default_dir="${ST_DIR}"
  [ -n "$default_dir" ] || default_dir="./sillytavern"
  if [ "$NON_INTERACTIVE" -eq 1 ] || { [ ! -t 0 ] && [ "$FORCE_MENU" -eq 0 ]; }; then
    printf '%s' "$default_dir"
    return 0
  fi
  printf '[agy-docker] 请确认全新 SillyTavern 目录（回车使用默认 %s）: ' "$default_dir" >&2
  local input=""
  read -r input || true
  if [ -n "$input" ]; then
    printf '%s' "$input"
  else
    printf '%s' "$default_dir"
  fi
}

# 交互询问初始化端口（留空自动静默分配 10000+ 随机空闲端口；手动输入冲突时提示重输）
ask_init_st_port() {
  local preset="${INIT_ST_PORT}"
  if [ "$NON_INTERACTIVE" -eq 1 ] || { [ ! -t 0 ] && [ "$FORCE_MENU" -eq 0 ]; }; then
    if [ -n "$preset" ]; then
      printf '%s' "$preset"
    else
      pick_random_high_port
    fi
    return 0
  fi

  if [ -n "$preset" ]; then
    if ! is_port_in_use "$preset"; then
      printf '%s' "$preset"
      return 0
    fi
    warn "端口 ${preset} 已被占用，请更换其他端口号。"
  fi

  local input=""
  while true; do
    printf '[agy-docker] 请输入酒馆端口号 [1024-65535，直接回车随机分配高位端口]: ' >&2
    read -r input || input=""
    input="${input#"${input%%[![:space:]]*}"}"
    input="${input%"${input##*[![:space:]]}"}"
    if [ -z "$input" ]; then
      pick_random_high_port
      return 0
    fi
    if ! printf '%s' "$input" | grep -Eq '^[0-9]+$' || [ "$input" -lt 1 ] || [ "$input" -gt 65535 ]; then
      warn "端口号无效：${input}（请输入 1..65535 之间的整数）。"
      continue
    fi
    if is_port_in_use "$input"; then
      warn "端口 ${input} 已被占用，请更换其他端口号。"
      continue
    fi
    printf '%s' "$input"
    return 0
  done
}

# 生成标准极简官方 SillyTavern Compose 目录（仅用于**全新初始化**，绝不覆盖既有文件）
init_official_sillytavern() {
  local target_dir="$1"
  local port="$2"
  local compose_file="${target_dir}/docker-compose.yml"

  [ -n "$target_dir" ] || die "未能确定全新 SillyTavern 目录，请通过 --st-dir <路径> 指定。"
  if [ -f "$compose_file" ]; then
    # 红线：已存在 compose 文件时一个字节都不改，直接沿用既有零污染叠加流程。
    log "已存在 ${compose_file}，跳过初始化。"
    return 0
  fi

  mkdir -p "$target_dir"
  mkdir -p "${target_dir}/config" "${target_dir}/data" "${target_dir}/plugins" "${target_dir}/extensions"

  cat > "$compose_file" <<EOF
services:
  sillytavern:
    image: ${DEFAULT_BASE_IMAGE}
    container_name: sillytavern
    ports:
      - "${port}:8000"
    volumes:
      - ./config:/home/node/app/config
      - ./data:/home/node/app/data
      - ./plugins:/home/node/app/plugins
      - ./extensions:/home/node/app/public/scripts/extensions/third-party
    restart: unless-stopped
EOF

  log "已生成标准官方 SillyTavern 配置：${compose_file}（宿主机端口 ${port} -> 容器 8000）"
  log "正在拉起官方基础容器（首次拉取镜像可能需要几分钟）..."
  "${COMPOSE_CMD[@]}" -f "$compose_file" up -d

  NEW_ST_INITIALIZED=1
  ST_DIR="$target_dir"
  ORIG_COMPOSE="$compose_file"
  CONTAINER_NAME="sillytavern"
  SERVICE_NAME="sillytavern"
  BASE_IMAGE="$DEFAULT_BASE_IMAGE"
  INIT_ST_PORT="$port"
  CONTAINER_FOUND=1
}

detect_host_lan_ip() {
  local ip=""
  if command -v hostname >/dev/null 2>&1; then
    ip="$(hostname -I 2>/dev/null | awk '{for(i=1;i<=NF;i++) if ($i !~ /^127\./ && $i !~ /:/) {print $i; exit}}' || true)"
  fi
  if [ -z "$ip" ] && command -v ip >/dev/null 2>&1; then
    ip="$(ip -4 route get 1.1.1.1 2>/dev/null | awk '{for(i=1;i<=NF;i++) if ($i=="src") {print $(i+1); exit}}' || true)"
  fi
  printf '%s' "$ip"
}

print_docker_access_urls() {
  local lan_ip=""
  lan_ip="$(detect_host_lan_ip)"
  log "  酒馆访问地址（本机）：  http://127.0.0.1:${ST_PORT}/"
  if [ -n "$lan_ip" ]; then
    log "  酒馆访问地址（局域网）：http://${lan_ip}:${ST_PORT}/"
  else
    log "  酒馆访问地址（局域网）：http://<你的NAS_IP>:${ST_PORT}/"
  fi
}

# 初始化收尾提示
print_init_st_summary() {
  [ "$NEW_ST_INITIALIZED" -eq 1 ] || return 0
  local lan_ip=""
  lan_ip="$(detect_host_lan_ip)"
  local lan_host="${lan_ip:-<你的NAS_IP>}"
  hint "============= 全新官方 SillyTavern 初始化完成 ============="
  hint "酒馆目录：${ST_DIR}"
  hint "本机访问：http://127.0.0.1:${ST_PORT}/"
  hint "局域网访问：http://${lan_host}:${ST_PORT}/"
  if [ "$WHITELIST_FIXED" -eq 0 ] && [ "$HOST_PROBE_CODE" != "403" ]; then
    hint "若访问被拒（403），可在 ${ST_DIR}/config/config.yaml 关闭 whitelistMode: true、加入 whitelist 或启用 basicAuthMode: true。"
  fi
}

# 既有容器 / compose 均未探测到时的决策入口：
# - --init-st（含 --non-interactive）：直接初始化官方 SillyTavern；
# - 交互模式：询问用户是否一键初始化；
# - 非交互且未传 --init-st：保持原有报错退出契约，绝不擅自创建任何文件。
ensure_st_environment() {
  if detect_existing_st_environment; then
    return 0
  fi

  if [ "$INIT_ST" -eq 1 ]; then
    local target_dir=""
    local port=""
    target_dir="$(ask_init_st_dir)"
    port="$(ask_init_st_port)"
    init_official_sillytavern "$target_dir" "$port"
    return 0
  fi

  if ask_init_st_consent; then
    local dir_choice=""
    local port_choice=""
    dir_choice="$(ask_init_st_dir)"
    port_choice="$(ask_init_st_port)"
    init_official_sillytavern "$dir_choice" "$port_choice"
    return 0
  fi

  die "未能自动探测到 SillyTavern 容器与 docker-compose.yml。可任选一种方式继续：① 全新安装官方酒馆：追加 --init-st（可配 --st-port 8000 / --st-dir ./sillytavern）；② 已有酒馆：通过 --container <容器名> 或 --st-dir <酒馆目录> 显式指定；③ 已有 compose：通过 --compose-file <路径> 指定。"
}

PLUGINS_HOST_DIR=""
EXTENSIONS_HOST_DIR=""
DATA_HOST_DIR=""
ST_PORT="${DEFAULT_ST_PORT}"
AGY_DIR=""
META_FILE=""
# 健康自检走容器内回环：容器内酒馆固定监听 8000，且不受宿主机网桥白名单 / 密码保护影响。
# 允许用环境变量覆写（默认 8000），便于非标准底座优雅兜底。
CONTAINER_ST_PORT="${AGY_TAVERN_CONTAINER_PORT:-8000}"
HEALTH_PATH="/api/plugins/agy-tavern-bridge/health"
# 健康自检轮询参数：60 次 × 0.75 秒 ≈ 45 秒等待窗口；弱机型 NAS 或自动化用例可覆写
HEALTH_MAX_TRIES="${AGY_TAVERN_HEALTH_MAX_TRIES:-60}"
HEALTH_POLL_INTERVAL="${AGY_TAVERN_HEALTH_POLL_INTERVAL:-0.75}"
# 宿主机侧探测结果（503 等非致命状态 / 403 白名单 / 401 密码保护）由 verify_stack 记录
HOST_PROBE_CODE=""
WHITELIST_FIXED=0

is_port_in_use() {
  local p="$1"
  if command -v ss >/dev/null 2>&1; then
    ss -tln 2>/dev/null | awk 'NR>1 {print $4}' | grep -Eq ":${p}$" && return 0
  elif command -v lsof >/dev/null 2>&1; then
    lsof -iTCP:"$p" -sTCP:LISTEN -Pn >/dev/null 2>&1 && return 0
  elif command -v netstat >/dev/null 2>&1; then
    netstat -tln 2>/dev/null | awk '{print $4}' | grep -Eq "(:|\\.)${p}$" && return 0
  fi
  if command -v docker >/dev/null 2>&1; then
    docker ps --format '{{.Ports}}' 2>/dev/null | grep -Eq ":${p}->" && return 0
  fi
  return 1
}

pick_random_high_port() {
  local attempt=0
  local p=0
  while [ "$attempt" -lt 50 ]; do
    p=$(( 10001 + ( (RANDOM * 32768 + RANDOM) % 49999 ) ))
    if ! is_port_in_use "$p"; then
      printf '%s' "$p"
      return 0
    fi
    attempt=$((attempt + 1))
  done
  printf '%s' "18765"
}

load_meta_if_exists() {
  if [ -n "$META_FILE" ] && [ -f "$META_FILE" ]; then
    # 仅解析固定键名，避免 source 任意代码
    while IFS='=' read -r k v; do
      [ -n "$k" ] || continue
      case "$k" in
        ORIG_BASE_IMAGE) [ -n "$BASE_IMAGE" ] || BASE_IMAGE="$v" ;;
        SERVICE_NAME) [ -n "$SERVICE_NAME" ] || SERVICE_NAME="$v" ;;
        ORIG_COMPOSE) [ -n "$ORIG_COMPOSE" ] || ORIG_COMPOSE="$v" ;;
        PLUGINS_HOST_DIR) [ -n "$PLUGINS_HOST_DIR" ] || PLUGINS_HOST_DIR="$v" ;;
        EXTENSIONS_HOST_DIR) [ -n "$EXTENSIONS_HOST_DIR" ] || EXTENSIONS_HOST_DIR="$v" ;;
        DATA_HOST_DIR) [ -n "$DATA_HOST_DIR" ] || DATA_HOST_DIR="$v" ;;
        ST_PORT) [ -n "$v" ] && ST_PORT="$v" ;;
        PROXY_URL) [ -n "$PROXY_URL" ] || PROXY_URL="$v" ;;
      esac
    done < "$META_FILE"
  fi
}

save_meta() {
  mkdir -p "$AGY_DIR"
  cat > "$META_FILE" <<EOF
CONTAINER_NAME=${CONTAINER_NAME}
ORIG_BASE_IMAGE=${BASE_IMAGE}
SERVICE_NAME=${SERVICE_NAME}
ORIG_COMPOSE=${ORIG_COMPOSE}
PLUGINS_HOST_DIR=${PLUGINS_HOST_DIR}
EXTENSIONS_HOST_DIR=${EXTENSIONS_HOST_DIR}
DATA_HOST_DIR=${DATA_HOST_DIR}
ST_PORT=${ST_PORT}
PROXY_URL=${PROXY_URL}
EOF
}

inspect_mount_source() {
  local container="$1"
  local dest="$2"
  docker inspect "$container" \
    --format "{{range .Mounts}}{{if eq .Destination \"${dest}\"}}{{.Source}}{{end}}{{end}}" 2>/dev/null || true
}

# 在容器内回环直接探测插件健康接口（首选，免疫宿主机网桥白名单 / Basic Auth）。
# 用法：probe_plugin_health_in_container <container>
# 成功时输出健康 JSON 并以 0 退出；容器未运行 / 接口未就绪均返回非 0。
# 探测优先级：容器内 curl（官方底座已安装）-> 容器内 node fetch（极简底座兜底）。
probe_plugin_health_in_container() {
  local container="${1:-}"
  [ -n "$container" ] || return 1
  local state=""
  state="$(docker inspect "$container" --format '{{.State.Status}}' 2>/dev/null || true)"
  [ "$state" = "running" ] || return 1

  local url="http://127.0.0.1:${CONTAINER_ST_PORT}${HEALTH_PATH}"
  local body=""

  body="$(docker exec "$container" curl -fsS --max-time 3 "$url" 2>/dev/null || true)"
  if [ -n "$body" ] && printf '%s' "$body" | grep -q '"ok"[[:space:]]*:[[:space:]]*true'; then
    printf '%s' "$body"
    return 0
  fi

  # 兜底：酒馆镜像必然自带 node，用 node fetch 走同一容器内回环，避免无 curl 的极简底座误判。
  body="$(docker exec "$container" node -e '
const url = process.argv[1];
fetch(url)
  .then(function (res) {
    if (!res.ok) process.exit(1);
    return res.text();
  })
  .then(function (text) {
    process.stdout.write(text);
  })
  .catch(function () {
    process.exit(1);
  });
' "$url" 2>/dev/null || true)"
  [ -n "$body" ] || return 1
  printf '%s' "$body" | grep -q '"ok"[[:space:]]*:[[:space:]]*true' || return 1
  printf '%s' "$body"
}

# 宿主机非致命探测：仅用于给出白名单 / 密码保护提示，绝不作为失败判据。
# 用例可覆写此函数注入固定的 HTTP 状态码，避免依赖真实网络环境。
probe_host_http_code() {
  local url="$1"
  curl -sS -o /dev/null -w '%{http_code}' --max-time 3 "$url" 2>/dev/null || printf '000'
}

maybe_disable_docker_whitelist() {
  [ "$NON_INTERACTIVE" -eq 0 ] || return 0
  if [ ! -t 0 ] && [ "$FORCE_MENU" -eq 0 ]; then
    return 0
  fi
  local cfg=""
  if [ -f "${ST_DIR}/config/config.yaml" ]; then
    cfg="${ST_DIR}/config/config.yaml"
  elif [ -f "${ST_DIR}/config.yaml" ]; then
    cfg="${ST_DIR}/config.yaml"
  else
    return 0
  fi
  grep -Eq '^[[:space:]]*whitelistMode[[:space:]]*:[[:space:]]*true([[:space:]]|$|#)' "$cfg" || return 0

  printf '[agy-docker] 是否自动备份 config.yaml 为 config.yaml.agy-bak，关闭白名单模式（whitelistMode: false）并重启酒馆？[Y/n]: '
  local ans=""
  read -r ans || ans=""
  case "$ans" in
    ""|y|Y|yes|YES)
      local bak="${cfg}.agy-bak"
      cp -f "$cfg" "$bak"
      local tmp="${cfg}.agy-tmp.$$"
      awk '
        BEGIN { seen_sec = 0 }
        /^[[:space:]]*whitelistMode[[:space:]]*:/ {
          match($0, /^[[:space:]]*/)
          print substr($0, 1, RLENGTH) "whitelistMode: false"
          next
        }
        /^[[:space:]]*securityOverride[[:space:]]*:/ {
          match($0, /^[[:space:]]*/)
          print substr($0, 1, RLENGTH) "securityOverride: true"
          seen_sec = 1
          next
        }
        { print }
        END {
          if (!seen_sec) {
            print "securityOverride: true"
          }
        }
      ' "$cfg" > "$tmp"
      mv -f "$tmp" "$cfg"
      local target_container="${CONTAINER_NAME:-$SERVICE_NAME}"
      docker restart "$target_container" >/dev/null || warn "容器重启失败：${target_container}（请手动执行 docker restart）"
      local wait_i=0
      while [ "$wait_i" -lt 20 ]; do
        if probe_plugin_health_in_container "$target_container" >/dev/null 2>&1; then
          break
        fi
        wait_i=$((wait_i + 1))
        sleep 0.75
      done
      WHITELIST_FIXED=1
      log "已备份至 ${bak}，已关闭 whitelistMode（并开启 securityOverride）并重启酒馆。"
      ;;
    *)
      ;;
  esac
}

# 记录并打印宿主机侧探测结果的友好提示（403 白名单 / 401 密码保护）。
report_host_probe_hint() {
  local code="${1:-}"
  case "$code" in
    403)
      HOST_PROBE_CODE="403"
      hint "检测到酒馆开启了 whitelistMode: true，宿主机访问返回 403。"
      hint "可在 config/config.yaml 将访问 IP 加入 whitelist、关闭 whitelistMode 或启用 basicAuthMode: true。"
      maybe_disable_docker_whitelist
      ;;
    401)
      HOST_PROBE_CODE="401"
      hint "检测到酒馆已启用 basicAuthMode 密码保护：浏览器访问时输入酒馆账号密码即可。"
      ;;
    *)
      HOST_PROBE_CODE=""
      ;;
  esac
}

discover_environment() {
  local label_workdir=""
  local label_compose=""
  local label_service=""
  local current_image=""
  local inspected_port=""

  if [ -n "$CONTAINER_NAME" ] && docker inspect "$CONTAINER_NAME" >/dev/null 2>&1; then
    label_workdir="$(docker inspect "$CONTAINER_NAME" --format '{{index .Config.Labels "com.docker.compose.project.working_dir"}}' 2>/dev/null || true)"
    label_compose="$(docker inspect "$CONTAINER_NAME" --format '{{index .Config.Labels "com.docker.compose.project.config_files"}}' 2>/dev/null || true)"
    label_service="$(docker inspect "$CONTAINER_NAME" --format '{{index .Config.Labels "com.docker.compose.service"}}' 2>/dev/null || true)"
    current_image="$(docker inspect "$CONTAINER_NAME" --format '{{.Config.Image}}' 2>/dev/null || true)"
    inspected_port="$(docker inspect "$CONTAINER_NAME" --format '{{with (index .NetworkSettings.Ports "8000/tcp")}}{{(index . 0).HostPort}}{{end}}' 2>/dev/null || true)"

    PLUGINS_HOST_DIR="$(inspect_mount_source "$CONTAINER_NAME" "/home/node/app/plugins")"
    EXTENSIONS_HOST_DIR="$(inspect_mount_source "$CONTAINER_NAME" "/home/node/app/public/scripts/extensions/third-party")"
    DATA_HOST_DIR="$(inspect_mount_source "$CONTAINER_NAME" "/home/node/app/data")"
  fi

  # 若是通过多个 -f 叠加启动的，com.docker.compose.project.config_files 是逗号分隔列表，取第一个原始 compose
  if [ -n "$label_compose" ]; then
    label_compose="${label_compose%%,*}"
  fi

  if [ -z "$ST_DIR" ]; then
    if [ -n "$label_workdir" ] && [ -d "$label_workdir" ]; then
      ST_DIR="$label_workdir"
    elif [ -n "$DATA_HOST_DIR" ]; then
      ST_DIR="$(dirname "$DATA_HOST_DIR")"
    elif [ -f "$(pwd)/docker-compose.yml" ]; then
      ST_DIR="$(pwd)"
    elif [ -f "$(dirname "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)")/docker-compose.yml" ]; then
      ST_DIR="$(dirname "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)")"
    fi
  fi

  [ -n "$ST_DIR" ] || die "未能自动确定酒馆根目录，请通过 --st-dir <路径> 指定。"
  ST_DIR="$(cd "$ST_DIR" && pwd)"
  AGY_DIR="${ST_DIR}/agy-bridge"
  META_FILE="${AGY_DIR}/meta.env"

  # 先加载既有 meta.env（确保当前已是 sillytavern-agy:local 时不会丢失原 BASE_IMAGE）
  load_meta_if_exists

  if [ -z "$ORIG_COMPOSE" ]; then
    if [ -n "$label_compose" ] && [ -f "$label_compose" ]; then
      ORIG_COMPOSE="$label_compose"
    elif [ -f "${ST_DIR}/docker-compose.yml" ]; then
      ORIG_COMPOSE="${ST_DIR}/docker-compose.yml"
    elif [ -f "${ST_DIR}/compose.yml" ]; then
      ORIG_COMPOSE="${ST_DIR}/compose.yml"
    elif [ -f "${ST_DIR}/docker-compose.yaml" ]; then
      ORIG_COMPOSE="${ST_DIR}/docker-compose.yaml"
    fi
  fi
  [ -n "$ORIG_COMPOSE" ] && [ -f "$ORIG_COMPOSE" ] || die "未找到原 docker-compose.yml（请通过 --compose-file 指定，或追加 --init-st 一键初始化全新官方酒馆）。"

  if [ -z "$SERVICE_NAME" ]; then
    SERVICE_NAME="${label_service:-sillytavern}"
  fi

  if [ -z "$BASE_IMAGE" ]; then
    if [ -n "$current_image" ] && [ "$current_image" != "$LOCAL_IMAGE" ]; then
      BASE_IMAGE="$current_image"
    else
      BASE_IMAGE="$DEFAULT_BASE_IMAGE"
    fi
  fi
  if [ "$BASE_IMAGE" = "$LOCAL_IMAGE" ]; then
    BASE_IMAGE="$DEFAULT_BASE_IMAGE"
  fi

  [ -n "$PLUGINS_HOST_DIR" ] || PLUGINS_HOST_DIR="${ST_DIR}/plugins"
  [ -n "$EXTENSIONS_HOST_DIR" ] || EXTENSIONS_HOST_DIR="${ST_DIR}/extensions"
  [ -n "$DATA_HOST_DIR" ] || DATA_HOST_DIR="${ST_DIR}/data"
  if [ "$NEW_ST_INITIALIZED" -eq 1 ] && [ -n "$INIT_ST_PORT" ]; then
    # 全新初始化时以 --st-port / 交互输入的端口为准（容器刚拉起，inspect 的端口映射可能尚未就绪）
    ST_PORT="$INIT_ST_PORT"
  elif [ -n "$inspected_port" ]; then
    ST_PORT="$inspected_port"
  fi
}

prompt_proxy_if_needed() {
  if [ -n "$PROXY_URL" ] || [ "$NON_INTERACTIVE" -eq 1 ]; then
    return 0
  fi
  # update 场景或已完成过首次安装（已有 meta.env / docker-compose.agy.yml）时，
  # 直接沿用原有代理设置（含未设置代理），不再重复询问；如需调整请显式传 --proxy <url>。
  if [ "$ACTION" = "update" ] || [ -f "$META_FILE" ] || [ -f "${AGY_DIR}/docker-compose.agy.yml" ]; then
    return 0
  fi
  if [ -t 0 ] || [ "$FORCE_MENU" -eq 1 ]; then
    printf '[agy-docker] 是否需要配置 HTTP/HTTPS 代理访问 Google？（已有透明代理直接回车跳过，例如 http://192.168.1.2:7890）: '
    local input=""
    read -r input || true
    if [ -n "$input" ]; then
      PROXY_URL="$input"
    fi
  fi
}

# ------------------------------------------------------------------ #
# 零 Node 裸机产物理：本地 dist -> --bundle-url -> 源码仓编译（本地 / 一次性容器）
# ------------------------------------------------------------------ #

# 宿主机是否具备可用的 Node.js >= 20 与 npm（缺一即视为「没有 Node」）
has_host_node_build_toolchain() {
  command -v node >/dev/null 2>&1 || return 1
  command -v npm >/dev/null 2>&1 || return 1
  local ver=""
  local major=""
  ver="$(node -v 2>/dev/null || true)"
  ver="${ver#v}"
  major="${ver%%.*}"
  case "$major" in
    '' | *[!0-9]*) return 1 ;;
  esac
  [ "$major" -ge 20 ] || return 1
  return 0
}

# 复制已编译好的 dist {st-server-plugin,st-ui-extension} 到目标目录（覆盖旧副本）
copy_dist_bundle() {
  local dist_root="$1"
  local out_dir="$2"
  rm -rf "${out_dir}/st-server-plugin" "${out_dir}/st-ui-extension"
  mkdir -p "$out_dir"
  cp -a "${dist_root}/st-server-plugin" "$out_dir/"
  cp -a "${dist_root}/st-ui-extension" "$out_dir/"
}

# 宿主机已有的 Node >= 20：直接在源码仓内安装依赖并构建
build_bundle_locally() {
  local repo_root="$1"
  local out_dir="$2"
  log "检测到宿主机已有 Node.js >= 20 与 npm，正在源码仓内编译插件产物…"
  if [ -f "${repo_root}/package-lock.json" ]; then
    ( cd "$repo_root" && npm ci --no-audit --no-fund ) || die "宿主机 npm ci 失败（源码仓：${repo_root}）。"
  else
    ( cd "$repo_root" && npm install --no-audit --no-fund ) || die "宿主机 npm install 失败（源码仓：${repo_root}）。"
  fi
  ( cd "$repo_root" && npm run build ) || die "宿主机 npm run build 失败（源码仓：${repo_root}）。"
  [ -f "${repo_root}/dist/st-server-plugin/index.mjs" ] || die "本地编译未产出 dist/st-server-plugin/index.mjs（源码仓：${repo_root}）。"
  copy_dist_bundle "${repo_root}/dist" "$out_dir"
  log "已在宿主机本地编译完成插件产物。"
}

# 宿主机没有 Node.js（或版本 < 20）：拉起一次性构建容器完成编译，宿主机彻底零 Node.js 依赖。
# 关键做法：源码只读挂载到 /src，先拷贝到容器内 /tmp/build 再编译，
# 只把 dist 产物拷回宿主机 —— 绝不在用户目录留下 root 属主的 node_modules。
build_bundle_in_container() {
  local repo_root="$1"
  local out_dir="$2"
  command -v docker >/dev/null 2>&1 || die "未检测到 docker 命令，无法在临时容器内编译插件产物。"
  log "宿主机未检测到 Node.js >= 20：正在用一次性容器 ${BUILD_IMAGE} 编译插件产物…"

  local run_args=()
  run_args+=(-v "${repo_root}:/src:ro")
  run_args+=(-v "${out_dir}:/out")
  run_args+=(-e "HOST_UID=$(id -u)")
  run_args+=(-e "HOST_GID=$(id -g)")
  run_args+=(-e "NPM_CONFIG_UPDATE_NOTIFIER=false")
  if [ -n "$PROXY_URL" ]; then
    run_args+=(-e "HTTP_PROXY=${PROXY_URL}")
    run_args+=(-e "HTTPS_PROXY=${PROXY_URL}")
    run_args+=(-e "NO_PROXY=localhost,127.0.0.1,::1")
  fi

  docker run --rm "${run_args[@]}" "$BUILD_IMAGE" sh -c '
set -eu
rm -rf /tmp/build
mkdir -p /tmp/build
tar -C /src --exclude=./node_modules --exclude=./dist --exclude=./.git -cf - . | tar -C /tmp/build -xf -
cd /tmp/build
if [ -f package-lock.json ]; then
  npm ci --no-audit --no-fund
else
  npm install --no-audit --no-fund
fi
npm run build
mkdir -p /out
rm -rf /out/st-server-plugin /out/st-ui-extension
cp -a /tmp/build/dist/st-server-plugin /out/
cp -a /tmp/build/dist/st-ui-extension /out/
if [ -n "${HOST_UID:-}" ] && [ -n "${HOST_GID:-}" ]; then
  chown -R "${HOST_UID}:${HOST_GID}" /out/st-server-plugin /out/st-ui-extension || true
fi
' || die "临时构建容器（${BUILD_IMAGE}）编译插件产物失败。可改用 --bundle-dir <目录> 或 --bundle-url <url> 提供预编译产物。"

  if [ ! -f "${out_dir}/st-server-plugin/index.mjs" ]; then
    die "临时构建容器未产出 st-server-plugin/index.mjs（输出目录：${out_dir}）。可改用 --bundle-dir <目录> 或 --bundle-url <url>。"
  fi
  log "已通过一次性容器完成插件产物编译。"
}

# 从 --bundle-url 下载预构建压缩包（.tar.gz / .tgz）并解出插件产物
fetch_bundle_from_url() {
  local url="$1"
  local out_dir="$2"
  local tmp_dir=""
  tmp_dir="$(mktemp -d 2>/dev/null || true)"
  [ -n "$tmp_dir" ] || die "无法创建临时目录，请检查宿主机 /tmp 可写性。"
  register_tmp_dir "$tmp_dir"

  log "正在下载预构建插件包：${url}"
  local archive="${tmp_dir}/bundle.tar.gz"
  if command -v curl >/dev/null 2>&1; then
    curl -fsSL --max-time 900 -o "$archive" "$url" || die "下载预构建插件包失败：${url}"
  elif command -v wget >/dev/null 2>&1; then
    wget -q -O "$archive" "$url" || die "下载预构建插件包失败：${url}"
  else
    die "宿主机既无 curl 也无 wget，无法下载 --bundle-url。请改用 --bundle-dir <目录>。"
  fi
  [ -s "$archive" ] || die "预构建插件包内容为空：${url}"

  local extract_dir="${tmp_dir}/extract"
  mkdir -p "$extract_dir"
  tar -xzf "$archive" -C "$extract_dir" || die "解压预构建插件包失败（仅支持 .tar.gz / .tgz）：${url}"

  local srv_src=""
  srv_src="$(find "$extract_dir" -type f -path '*/st-server-plugin/index.mjs' 2>/dev/null | head -n 1 || true)"
  [ -n "$srv_src" ] || die "预构建插件包内找不到 st-server-plugin/index.mjs：${url}"
  local bundle_root=""
  bundle_root="$(cd "$(dirname "$srv_src")/.." && pwd)"
  local ui_dir="${bundle_root}/st-ui-extension"
  [ -f "${ui_dir}/index.js" ] || die "预构建插件包内找不到 st-ui-extension/index.js：${url}"
  [ -f "${ui_dir}/style.css" ] || die "预构建插件包内找不到 st-ui-extension/style.css：${url}"
  [ -f "${ui_dir}/manifest.json" ] || die "预构建插件包内找不到 st-ui-extension/manifest.json：${url}"

  copy_dist_bundle "$bundle_root" "$out_dir"
  rm -rf "$tmp_dir"
  log "已从远程预构建包解出插件产物：${url}"
}

# 将源码仓库浅克隆到目标目录（宿主机无 git 时自动退回一次性构建容器执行克隆）
clone_repo_shallow() {
  local url="$1"
  local repo_dir="$2"
  if command -v git >/dev/null 2>&1; then
    log "正在克隆源码仓库：${url}"
    git clone --depth 1 "$url" "$repo_dir" || die "克隆源码仓库失败：${url}"
  elif command -v docker >/dev/null 2>&1; then
    log "宿主机无 git，正在用一次性容器克隆源码仓库：${url}"
    mkdir -p "$repo_dir"
    local clone_args=()
    clone_args+=(--user "$(id -u):$(id -g)")
    clone_args+=(-v "${repo_dir}:/repo" -w /repo)
    if [ -n "$PROXY_URL" ]; then
      clone_args+=(-e "HTTP_PROXY=${PROXY_URL}" -e "HTTPS_PROXY=${PROXY_URL}" -e "NO_PROXY=localhost,127.0.0.1,::1")
    fi
    docker run --rm "${clone_args[@]}" --entrypoint git "$BUILD_IMAGE" clone --depth 1 "$url" /repo \
      || die "容器内克隆源码仓库失败：${url}"
  else
    die "宿主机既无 git 也无 docker，无法克隆源码仓库：${url}"
  fi

  [ -f "${repo_dir}/package.json" ] || die "克隆到的源码仓缺少 package.json：${url}"
}

# 既无本地 dist 又不在源码仓：按 --repo 克隆源码到临时目录后自动编译
clone_and_build_repo() {
  local url="$1"
  local out_dir="$2"
  local tmp_dir=""
  tmp_dir="$(mktemp -d 2>/dev/null || true)"
  [ -n "$tmp_dir" ] || die "无法创建临时目录，请检查宿主机 /tmp 可写性。"
  register_tmp_dir "$tmp_dir"

  local repo_dir="${tmp_dir}/repo"
  clone_repo_shallow "$url" "$repo_dir"
  if has_host_node_build_toolchain; then
    build_bundle_locally "$repo_dir" "$out_dir"
  else
    build_bundle_in_container "$repo_dir" "$out_dir"
  fi
}

# 解析编译产物来源目录，结果写入全局 BUILD_OUT_DIR
resolve_bundle_dir() {
  local repo_root="$1"
  BUILD_OUT_DIR="$(mktemp -d 2>/dev/null || true)"
  [ -n "$BUILD_OUT_DIR" ] || die "无法创建临时目录，请检查宿主机 /tmp 可写性。"
  register_tmp_dir "$BUILD_OUT_DIR"

  if [ -n "$BUNDLE_URL" ]; then
    fetch_bundle_from_url "$BUNDLE_URL" "$BUILD_OUT_DIR"
  elif [ -n "$repo_root" ] && [ -f "${repo_root}/package.json" ] && [ -d "${repo_root}/src" ]; then
    if has_host_node_build_toolchain; then
      build_bundle_locally "$repo_root" "$BUILD_OUT_DIR"
    else
      build_bundle_in_container "$repo_root" "$BUILD_OUT_DIR"
    fi
  else
    if [ -n "$REPO_URL" ]; then
      clone_and_build_repo "$REPO_URL" "$BUILD_OUT_DIR"
    else
      die "既未找到本地 dist/、也不在源码仓内、且未指定 --bundle-url：请任选一种方式继续：① --bundle-url <预构建包 .tar.gz 地址>；② --bundle-dir <已编译产物目录>；③ 在源码仓内运行本脚本（自动用一次性容器编译）；④ --repo <仓库地址> 自动克隆并编译。"
    fi
  fi

  [ -f "${BUILD_OUT_DIR}/st-server-plugin/index.mjs" ] || die "产物缺失：${BUILD_OUT_DIR}/st-server-plugin/index.mjs"
  [ -f "${BUILD_OUT_DIR}/st-ui-extension/index.js" ] || die "产物缺失：${BUILD_OUT_DIR}/st-ui-extension/index.js"
  [ -f "${BUILD_OUT_DIR}/st-ui-extension/style.css" ] || die "产物缺失：${BUILD_OUT_DIR}/st-ui-extension/style.css"
  [ -f "${BUILD_OUT_DIR}/st-ui-extension/manifest.json" ] || die "产物缺失：${BUILD_OUT_DIR}/st-ui-extension/manifest.json"
}

sync_bundle_files() {
  local script_dir
  script_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
  local repo_root
  repo_root="$(cd "${script_dir}/.." && pwd)"
  if [ ! -f "${repo_root}/package.json" ]; then
    repo_root=""
  fi

  mkdir -p "${AGY_DIR}/server-plugin" "${AGY_DIR}/ui-extension" "${AGY_DIR}/home" "${AGY_DIR}/bin"
  : > "${AGY_DIR}/bin/.gitkeep"

  # #6 实测结论（agy 1.5.25 / NAS Docker 三组受控实验）：
  # 预置 {"colorScheme":"terminal"} **无效** —— 官方 CLI 会直接丢弃该键，
  # 首次引导的真实阻断点是第 2 步「Terms of Service & Data Use」同意页，
  # 插件按合规红线**绝不**代替用户勾选同意。因此这里不再写入任何 settings.json，
  # 避免对用户家目录做无意义写入；引导页改由探针「命中即秒退 + 保号不清空」兜底。

  # 解析产物来源目录：
  # 显式 --bundle-dir > 源码仓已编译 dist/ > 随脚本携带 > 复用 agy-bridge 既有产物 > 自动补齐
  local resolved_bundle=""
  if [ -n "$BUNDLE_DIR" ]; then
    resolved_bundle="$BUNDLE_DIR"
  elif [ -f "${script_dir}/../dist/st-server-plugin/index.mjs" ]; then
    resolved_bundle="${script_dir}/../dist"
  elif [ -f "${script_dir}/st-server-plugin/index.mjs" ]; then
    resolved_bundle="$script_dir"
  fi

  # 既有 agy-bridge/ 产物优先复用（保持 update / 重复 enable 的既有零污染契约）
  local reuse_existing=0
  if [ -z "$resolved_bundle" ] \
    && [ -f "${AGY_DIR}/server-plugin/index.mjs" ] \
    && [ -f "${AGY_DIR}/ui-extension/index.js" ] \
    && [ -f "${AGY_DIR}/ui-extension/style.css" ] \
    && [ -f "${AGY_DIR}/ui-extension/manifest.json" ]; then
    reuse_existing=1
  fi

  # 零 Node 裸机自动补齐：确实没有任何现成产物时，
  # 按 --bundle-url -> 源码仓编译（宿主机 Node >= 20 则本地编译，否则一次性容器编译）自动获取。
  # 单文件运行（如 /tmp/docker-setup.sh）且未显式指定来源时，默认使用官方仓库临时克隆并编译。
  if [ -z "$resolved_bundle" ] && [ "$reuse_existing" -eq 0 ]; then
    if [ -z "$BUNDLE_URL" ] && [ -z "$repo_root" ] && [ -z "$REPO_URL" ]; then
      REPO_URL="$DEFAULT_REPO_URL"
    fi
    resolve_bundle_dir "$repo_root"
    resolved_bundle="$BUILD_OUT_DIR"
  fi

  if [ -n "$resolved_bundle" ]; then
    local srv_src="${resolved_bundle}/st-server-plugin/index.mjs"
    local ui_dir="${resolved_bundle}/st-ui-extension"
    [ -f "$srv_src" ] || die "产物缺失：$srv_src"
    [ -f "${ui_dir}/index.js" ] || die "产物缺失：${ui_dir}/index.js"
    [ -f "${ui_dir}/style.css" ] || die "产物缺失：${ui_dir}/style.css"
    [ -f "${ui_dir}/manifest.json" ] || die "产物缺失：${ui_dir}/manifest.json"

    cp -f "$srv_src" "${AGY_DIR}/server-plugin/index.mjs"
    cp -f "${ui_dir}/index.js" "${AGY_DIR}/ui-extension/index.js"
    cp -f "${ui_dir}/style.css" "${AGY_DIR}/ui-extension/style.css"
    cp -f "${ui_dir}/manifest.json" "${AGY_DIR}/ui-extension/manifest.json"
    log "已同步最新插件产物到 ${AGY_DIR}/{server-plugin,ui-extension}"
  else
    [ -f "${AGY_DIR}/server-plugin/index.mjs" ] || die "缺少服务端插件文件：${AGY_DIR}/server-plugin/index.mjs（请通过 --bundle-dir 传入编译产物目录）"
    [ -f "${AGY_DIR}/ui-extension/index.js" ] || die "缺少前端扩展文件：${AGY_DIR}/ui-extension/index.js（请通过 --bundle-dir 传入编译产物目录）"
    log "复用已有插件产物：${AGY_DIR}/{server-plugin,ui-extension}"
  fi

  # 同步本脚本自身到 agy-bridge/docker-setup.sh，确保网页菜单展示的命令直接可用
  local self_path="${script_dir}/$(basename "${BASH_SOURCE[0]}")"
  local target_script="${AGY_DIR}/${SCRIPT_NAME}"
  if [ "$self_path" != "$target_script" ] && [ -f "$self_path" ]; then
    cp -f "$self_path" "$target_script"
    chmod +x "$target_script"
  fi

  # 可选：拷贝本地 agy 二进制以离线构建
  if [ -n "$AGY_BIN_SRC" ]; then
    [ -f "$AGY_BIN_SRC" ] || die "找不到指定的本地 agy 二进制：${AGY_BIN_SRC}"
    cp -f "$AGY_BIN_SRC" "${AGY_DIR}/bin/agy"
    chmod 0755 "${AGY_DIR}/bin/agy"
    log "已预置本地 agy 二进制：${AGY_DIR}/bin/agy"
  fi
}

check_duplicate_ui_extension() {
  local dup_dir="${DATA_HOST_DIR}/default-user/extensions/agy-tavern-bridge-ui"
  if [ -d "$dup_dir" ]; then
    warn "检测到用户目录已存在旧版前端扩展副本：${dup_dir}"
    warn "为避免酒馆同时加载两份前端扩展，建议手动备份后移除该副本，仅保留 agy-bridge/ui-extension 纯挂载。"
  fi
}

generate_dockerfile() {
  cat > "${AGY_DIR}/Dockerfile.agy" <<'EOF'
ARG BASE_IMAGE=ghcr.io/sillytavern/sillytavern:latest
FROM ${BASE_IMAGE} AS st_base

FROM node:24-bookworm-slim
ARG HTTP_PROXY
ARG HTTPS_PROXY
ARG NO_PROXY=localhost,127.0.0.1,::1
ARG AGY_INSTALL_URL=https://antigravity.google/cli/install.sh

RUN apt-get update && apt-get install -y --no-install-recommends \
    bash ca-certificates curl git gosu tini util-linux \
    && ln -sf /usr/sbin/gosu /usr/local/bin/su-exec \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /home/node/app
COPY --from=st_base /home/node/app /home/node/app

COPY bin/ /tmp/agy-bin/
RUN set -e; \
    if [ -f /tmp/agy-bin/agy ]; then \
      install -m 0755 /tmp/agy-bin/agy /usr/local/bin/agy; \
    else \
      curl -fsSL "${AGY_INSTALL_URL}" | bash; \
      if [ -x /root/.local/bin/agy ]; then \
        ln -sf /root/.local/bin/agy /usr/local/bin/agy; \
      elif command -v agy >/dev/null 2>&1; then \
        ln -sf "$(command -v agy)" /usr/local/bin/agy; \
      fi; \
    fi; \
    rm -rf /tmp/agy-bin; \
    agy --version

ENTRYPOINT ["tini", "--", "/bin/bash", "./docker-entrypoint.sh"]
EOF
}

generate_overlay_compose() {
  local compose_out="${AGY_DIR}/docker-compose.agy.yml"
  {
    printf 'services:\n'
    printf '  %s:\n' "$SERVICE_NAME"
    printf '    image: %s\n' "$LOCAL_IMAGE"
    printf '    build:\n'
    printf '      context: "%s"\n' "$AGY_DIR"
    printf '      dockerfile: Dockerfile.agy\n'
    printf '      args:\n'
    printf '        BASE_IMAGE: "%s"\n' "$BASE_IMAGE"
    printf '        AGY_INSTALL_URL: "%s"\n' "$AGY_INSTALL_URL"
    if [ -n "$PROXY_URL" ]; then
      printf '        HTTP_PROXY: "%s"\n' "$PROXY_URL"
      printf '        HTTPS_PROXY: "%s"\n' "$PROXY_URL"
      printf '        NO_PROXY: "localhost,127.0.0.1,::1"\n'
    fi
    printf '    environment:\n'
    printf '      - SILLYTAVERN_ENABLESERVERPLUGINS=true\n'
    printf '      - AGY_TAVERN_DOCKER=1\n'
    printf '      - AGY_TAVERN_ST_DATA_DIR=/home/node/app/data\n'
    if [ -n "$PROXY_URL" ]; then
      printf '      - HTTP_PROXY=%s\n' "$PROXY_URL"
      printf '      - HTTPS_PROXY=%s\n' "$PROXY_URL"
      printf '      - http_proxy=%s\n' "$PROXY_URL"
      printf '      - https_proxy=%s\n' "$PROXY_URL"
      printf '      - NO_PROXY=localhost,127.0.0.1,::1\n'
      printf '      - no_proxy=localhost,127.0.0.1,::1\n'
    fi
    printf '    volumes:\n'
    printf '      - "%s/server-plugin:/home/node/app/plugins/agy-tavern-bridge:ro"\n' "$AGY_DIR"
    printf '      - "%s/ui-extension:/home/node/app/public/scripts/extensions/third-party/agy-tavern-bridge-ui:ro"\n' "$AGY_DIR"
    printf '      - "%s/home:/root/.gemini"\n' "$AGY_DIR"
  } > "$compose_out"
}

cleanup_empty_mountpoints() {
  local mp_plugin="${PLUGINS_HOST_DIR}/agy-tavern-bridge"
  local mp_ui="${EXTENSIONS_HOST_DIR}/agy-tavern-bridge-ui"

  if [ -d "$mp_plugin" ]; then
    if rmdir "$mp_plugin" 2>/dev/null; then
      log "已清理空挂载点目录：${mp_plugin}"
    else
      warn "挂载点目录非空，已跳过保留：${mp_plugin}"
    fi
  fi

  if [ -d "$mp_ui" ]; then
    if rmdir "$mp_ui" 2>/dev/null; then
      log "已清理空挂载点目录：${mp_ui}"
    else
      warn "挂载点目录非空，已跳过保留：${mp_ui}"
    fi
  fi
}

verify_stack() {
  local container="$CONTAINER_NAME"
  [ -n "$container" ] || container="$SERVICE_NAME"

  log "正在等待酒馆与插件完成启动，并在容器内回环执行健康自检（宿主机端口 ${ST_PORT}）..."
  local ok_health=0
  local health_body=""
  local i=0
  while [ "$i" -lt "$HEALTH_MAX_TRIES" ]; do
    # 首选容器内回环探测：容器里 127.0.0.1:8000 恒等于酒馆自身监听地址，
    # 既不受宿主机 Docker 网桥 NAT 影响，也不受 whitelistMode / basicAuthMode 拦截。
    if health_body="$(probe_plugin_health_in_container "$container")" && [ -n "$health_body" ]; then
      ok_health=1
      break
    fi
    i=$((i + 1))
    sleep "$HEALTH_POLL_INTERVAL"
  done

  [ "$ok_health" -eq 1 ] || die "健康自检失败：容器内回环 ${HEALTH_PATH} 在约 45 秒（${HEALTH_MAX_TRIES} 次轮询）内未返回 ok=true（容器：${container}，容器内端口：${CONTAINER_ST_PORT}）。"

  local agy_ver
  agy_ver="$(docker exec "$container" agy --version 2>/dev/null || true)"
  [ -n "$agy_ver" ] || die "健康自检失败：容器内 agy --version 不可用。"

  local script_path
  script_path="$(docker exec "$container" sh -c 'command -v script' 2>/dev/null || true)"
  [ -n "$script_path" ] || warn "容器内未检测到 script 伪终端工具，邮箱自动探测可能降级。"

  log "自检全部通过！"
  print_docker_access_urls
  log "  首次登录：浏览器打开上方地址 -> 进入插件控制中心点击「网页登录」完成 Google 账号授权即可开聊。"
  log "  容器底座：${LOCAL_IMAGE}（基于 ${BASE_IMAGE}）"
  log "  官方 CLI：agy ${agy_ver} | 伪终端：${script_path:-未检测到}"
  log "  插件健康：${health_body}"
  log "  持久化卷：${AGY_DIR}/home -> /root/.gemini"

  # 非致命宿主机探测：403（whitelistMode）/ 401（basicAuthMode）只提示、绝不让 enable 失败。
  local host_code=""
  host_code="$(probe_host_http_code "http://127.0.0.1:${ST_PORT}/")"
  report_host_probe_hint "$host_code"
  if [ "$host_code" != "403" ] && [ "$host_code" != "401" ]; then
    log "  宿主机探测：HTTP ${host_code}"
  fi

  print_init_st_summary

  log "  常用命令："
  log "    暂停关闭：bash ${AGY_DIR}/${SCRIPT_NAME} disable"
  log "    彻底卸载：bash ${AGY_DIR}/${SCRIPT_NAME} uninstall"
}

UPDATE_BEFORE_LABEL=""
UPDATE_REPO_ROOT=""
UPDATE_CANCELLED=0

read_json_version_from_text() {
  printf '%s' "${1:-}" | grep -Eo '"version"[[:space:]]*:[[:space:]]*"[^"]+"' | head -n 1 | sed -E 's/^"version"[[:space:]]*:[[:space:]]*"([^"]+)"$/\1/' || true
}

read_json_version_from_file() {
  local file="$1"
  [ -f "$file" ] || return 0
  read_json_version_from_text "$(cat "$file" 2>/dev/null || true)"
}

git_short_commit() {
  local repo="$1"
  local ref="${2:-HEAD}"
  git -C "$repo" rev-parse --short "$ref" 2>/dev/null || true
}

format_version_label() {
  local ver="${1:-}"
  local sha="${2:-}"
  if [ -n "$ver" ] && [ -n "$sha" ]; then
    printf 'v%s (%s)' "$ver" "$sha"
  elif [ -n "$ver" ]; then
    printf 'v%s' "$ver"
  elif [ -n "$sha" ]; then
    printf '(%s)' "$sha"
  else
    printf '%s' '未知'
  fi
}

wait_for_exit_confirm() {
  if [ "$NON_INTERACTIVE" -eq 0 ] && [ -t 0 ]; then
    printf '\n按回车键退出...'
    local _dummy=""
    read -r _dummy || true
  fi
}

refresh_repo_for_update() {
  UPDATE_BEFORE_LABEL=""
  UPDATE_REPO_ROOT=""
  UPDATE_CANCELLED=0
  [ "$ACTION" = "update" ] || return 0
  [ -z "$BUNDLE_DIR" ] && [ -z "$BUNDLE_URL" ] || return 0

  local script_dir=""
  script_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
  local repo_root=""
  local candidate=""
  candidate="$(cd "${script_dir}/.." && pwd)"
  if [ -f "${candidate}/package.json" ] && [ -d "${candidate}/src" ]; then
    repo_root="$candidate"
  else
    for candidate in "$PWD" "${HOME}/antigravity-tavern-plugin"; do
      if [ -n "$candidate" ] && [ -f "${candidate}/package.json" ] && [ -f "${candidate}/plugin.json" ] && [ -d "${candidate}/src" ]; then
        repo_root="$candidate"
        break
      fi
    done
  fi

  if [ -z "$repo_root" ]; then
    # 单文件运行（如 /tmp/docker-setup.sh 或 agy-bridge/docker-setup.sh）且本机未定位到源码仓：
    # 自动从远程仓库临时克隆最新源码、对比版本后重新编译并覆盖更新，无需用户记忆源码目录。
    local effective_repo="${REPO_URL:-$DEFAULT_REPO_URL}"
    local deployed_ver=""
    if [ -f "${AGY_DIR}/ui-extension/manifest.json" ]; then
      deployed_ver="$(read_json_version_from_file "${AGY_DIR}/ui-extension/manifest.json")"
    fi
    if [ -n "$deployed_ver" ]; then
      UPDATE_BEFORE_LABEL="v${deployed_ver}"
    fi

    log "update 场景：未检测到本地源码仓，正在从远程仓库拉取最新源码..."
    local tmp_dir=""
    tmp_dir="$(mktemp -d 2>/dev/null || true)"
    [ -n "$tmp_dir" ] || die "无法创建临时目录，请检查宿主机 /tmp 可写性。"
    register_tmp_dir "$tmp_dir"

    local tmp_repo="${tmp_dir}/repo"
    clone_repo_shallow "$effective_repo" "$tmp_repo"
    UPDATE_REPO_ROOT="$tmp_repo"

    local remote_ver="" remote_sha="" remote_label=""
    remote_ver="$(read_json_version_from_file "${tmp_repo}/package.json")"
    if [ -z "$remote_ver" ]; then
      remote_ver="$(read_json_version_from_file "${tmp_repo}/plugin.json")"
    fi
    if [ -d "${tmp_repo}/.git" ] && command -v git >/dev/null 2>&1; then
      remote_sha="$(git_short_commit "$tmp_repo" "HEAD")"
    fi
    remote_label="$(format_version_label "$remote_ver" "$remote_sha")"

    if [ -n "$deployed_ver" ]; then
      log "  当前已部署版本：v${deployed_ver}"
    fi
    log "  仓库最新版本：${remote_label}"

    if [ "$NON_INTERACTIVE" -eq 0 ] && [ -t 0 ]; then
      local confirm_ans=""
      printf '[agy-docker] 是否立即基于最新代码重新编译并更新插件？[Y/n]: '
      read -r confirm_ans || confirm_ans=""
      case "$confirm_ans" in
        n|N|no|NO)
          log "已取消更新，未做任何改动。"
          UPDATE_CANCELLED=1
          return 0
          ;;
      esac
    fi

    log "update 场景：正在基于最新源码重新编译插件产物..."
    resolve_bundle_dir "$tmp_repo"
    BUNDLE_DIR="$BUILD_OUT_DIR"
    return 0
  fi

  UPDATE_REPO_ROOT="$repo_root"

  log "update 场景：正在检查本地版本与远程仓库最新版本..."
  local local_ver="" local_sha="" local_label="" deployed_ver=""
  local_ver="$(read_json_version_from_file "${repo_root}/package.json")"
  if [ -z "$local_ver" ]; then
    local_ver="$(read_json_version_from_file "${repo_root}/plugin.json")"
  fi
  if [ -d "${repo_root}/.git" ] && command -v git >/dev/null 2>&1; then
    local_sha="$(git_short_commit "$repo_root" "HEAD")"
  fi
  local_label="$(format_version_label "$local_ver" "$local_sha")"
  UPDATE_BEFORE_LABEL="$local_label"
  if [ -f "${AGY_DIR}/ui-extension/manifest.json" ]; then
    deployed_ver="$(read_json_version_from_file "${AGY_DIR}/ui-extension/manifest.json")"
  fi

  local fetch_ok=0 upstream_ref="" remote_ver="" remote_sha="" remote_label="未知" behind_count=0
  if [ -d "${repo_root}/.git" ] && command -v git >/dev/null 2>&1; then
    if git -C "${repo_root}" fetch --quiet 2>/dev/null; then
      fetch_ok=1
    fi
    upstream_ref="$(git -C "${repo_root}" rev-parse --abbrev-ref --symbolic-full-name '@{u}' 2>/dev/null || true)"
    if [ -z "$upstream_ref" ] && git -C "${repo_root}" rev-parse --verify origin/main >/dev/null 2>&1; then
      upstream_ref="origin/main"
    fi
    if [ -n "$upstream_ref" ]; then
      remote_sha="$(git_short_commit "$repo_root" "$upstream_ref")"
      local remote_pkg=""
      remote_pkg="$(git -C "${repo_root}" show "${upstream_ref}:package.json" 2>/dev/null || true)"
      remote_ver="$(read_json_version_from_text "$remote_pkg")"
      remote_label="$(format_version_label "$remote_ver" "$remote_sha")"
      local raw_behind=""
      raw_behind="$(git -C "${repo_root}" rev-list --count "HEAD..${upstream_ref}" 2>/dev/null || true)"
      case "$raw_behind" in
        ''|*[!0-9]*) behind_count=0 ;;
        *) behind_count="$raw_behind" ;;
      esac
    fi
  fi

  log "  本地仓库版本：${local_label}"
  if [ -n "$deployed_ver" ]; then
    log "  当前已部署版本：v${deployed_ver}"
  fi
  if [ "$remote_label" != "未知" ]; then
    if [ "$behind_count" -gt 0 ]; then
      log "  仓库最新版本：${remote_label}（落后 ${behind_count} 个提交）"
    else
      log "  仓库最新版本：${remote_label}"
    fi
  elif [ -d "${repo_root}/.git" ]; then
    warn "未能获取远程仓库最新提交信息（网络受限或未配置远端分支），可选择基于本地代码继续同步。"
  fi

  local has_update=0
  if [ "$behind_count" -gt 0 ]; then
    has_update=1
  elif [ -n "$remote_ver" ] && [ -n "$local_ver" ] && [ "$remote_ver" != "$local_ver" ]; then
    has_update=1
  elif [ -n "$deployed_ver" ] && [ -n "$local_ver" ] && [ "$deployed_ver" != "$local_ver" ]; then
    has_update=1
  fi

  if [ "$NON_INTERACTIVE" -eq 0 ] && [ -t 0 ]; then
    local confirm_ans=""
    if [ "$has_update" -eq 1 ]; then
      printf '[agy-docker] 检测到新版本或待同步变更，是否立即更新？[Y/n]: '
      read -r confirm_ans || confirm_ans=""
      case "$confirm_ans" in
        n|N|no|NO)
          log "已取消更新，未做任何改动。"
          UPDATE_CANCELLED=1
          return 0
          ;;
      esac
    elif [ "$fetch_ok" -eq 1 ]; then
      log "当前已是最新版本：${local_label}"
      printf '[agy-docker] 当前已是最新版本，是否仍要强制重新构建并同步？[y/N]: '
      read -r confirm_ans || confirm_ans=""
      case "$confirm_ans" in
        y|Y|yes|YES) ;;
        *)
          log "已取消更新，未做任何改动。"
          UPDATE_CANCELLED=1
          return 0
          ;;
      esac
    else
      printf '[agy-docker] 未能连接远程仓库检查更新，是否基于当前本地代码重新构建并同步？[Y/n]: '
      read -r confirm_ans || confirm_ans=""
      case "$confirm_ans" in
        n|N|no|NO)
          log "已取消更新，未做任何改动。"
          UPDATE_CANCELLED=1
          return 0
          ;;
      esac
    fi
  fi

  if [ -d "${repo_root}/.git" ] && command -v git >/dev/null 2>&1; then
    log "update 场景：检测到源码仓库，正在尝试拉取最新代码（git pull --ff-only）..."
    if ! git -C "${repo_root}" pull --ff-only; then
      warn "git pull --ff-only 失败（本地修改或网络问题），将继续基于当前本地源码重新编译。"
    fi
  fi

  log "update 场景：正在基于最新源码重新编译插件产物..."
  resolve_bundle_dir "$repo_root"
  BUNDLE_DIR="$BUILD_OUT_DIR"
}

cmd_enable_or_update() {
  check_host_arch
  prompt_proxy_if_needed
  refresh_repo_for_update
  if [ "$UPDATE_CANCELLED" -eq 1 ]; then
    wait_for_exit_confirm
    return 0
  fi
  sync_bundle_files
  check_duplicate_ui_extension
  generate_dockerfile
  generate_overlay_compose
  save_meta

  if [ "$DO_PULL" -eq 1 ]; then
    log "正在拉取最新基础镜像：${BASE_IMAGE}"
    docker pull "$BASE_IMAGE"
  fi

  log "正在构建并叠加启动容器..."
  if [ -n "$UNWRITABLE_HOME_TMP" ] && ! grep -Eq '\$\{?HOME\b' "$ORIG_COMPOSE" 2>/dev/null; then
    HOME="$UNWRITABLE_HOME_TMP" "${COMPOSE_CMD[@]}" \
      -f "$ORIG_COMPOSE" \
      -f "${AGY_DIR}/docker-compose.agy.yml" \
      up -d --build
  else
    "${COMPOSE_CMD[@]}" \
      -f "$ORIG_COMPOSE" \
      -f "${AGY_DIR}/docker-compose.agy.yml" \
      up -d --build
  fi

  # #11：update 场景必须显式重启容器。
  #
  # docker compose up -d --build 在镜像 tag 与挂载路径都没变化时**不会**重建容器，
  # 于是 bind-mount 进去的新版 server-plugin/index.mjs 仍然不会被 Node.js 重新加载，
  # 用户会误以为「update 执行完了但插件还是旧代码」。这里在 update 且容器已在运行时
  # 补一次 docker restart，强制进程重新读取挂载目录里的最新产物。
  if [ "$ACTION" = "update" ]; then
    local target_container="${CONTAINER_NAME:-$SERVICE_NAME}"
    local running_state=""
    running_state="$(docker inspect "$target_container" --format "{{.State.Status}}" 2>/dev/null || true)"
    if [ "$running_state" = "running" ]; then
      log "update 场景：正在重启容器 ${target_container} 以重新加载最新插件产物..."
      docker restart "$target_container" >/dev/null || warn "容器重启失败：${target_container}（请手动执行 docker restart）"
    else
      log "update 场景：容器 ${target_container} 当前状态为「${running_state:-未知}」，跳过显式重启。"
    fi
  fi

  verify_stack

  if [ "$ACTION" = "update" ]; then
    local after_ver="" after_sha="" after_label=""
    if [ -n "$UPDATE_REPO_ROOT" ]; then
      after_ver="$(read_json_version_from_file "${UPDATE_REPO_ROOT}/package.json")"
      if [ -z "$after_ver" ]; then
        after_ver="$(read_json_version_from_file "${UPDATE_REPO_ROOT}/plugin.json")"
      fi
      if [ -d "${UPDATE_REPO_ROOT}/.git" ] && command -v git >/dev/null 2>&1; then
        after_sha="$(git_short_commit "$UPDATE_REPO_ROOT" "HEAD")"
      fi
    elif [ -f "${AGY_DIR}/ui-extension/manifest.json" ]; then
      after_ver="$(read_json_version_from_file "${AGY_DIR}/ui-extension/manifest.json")"
    fi
    after_label="$(format_version_label "$after_ver" "$after_sha")"
    log "================ 插件更新成功 ================"
    if [ -n "$UPDATE_BEFORE_LABEL" ] && [ "$UPDATE_BEFORE_LABEL" != "$after_label" ]; then
      log "更新成功！版本：${UPDATE_BEFORE_LABEL} -> ${after_label}（当前运行版本：${after_label}）"
    else
      log "更新成功！当前运行版本：${after_label}"
    fi
    wait_for_exit_confirm
  fi
}

cmd_disable() {
  log "正在暂停 Antigravity Tavern Bridge 并切回原官方镜像..."
  "${COMPOSE_CMD[@]}" -f "$ORIG_COMPOSE" up -d --no-build
  cleanup_empty_mountpoints
  log "已切回原官方容器，随时可运行 enable 恢复。"
}

cmd_uninstall() {
  log "正在卸载 Antigravity Tavern Bridge 并还原原官方容器..."
  "${COMPOSE_CMD[@]}" -f "$ORIG_COMPOSE" up -d --no-build
  cleanup_empty_mountpoints

  if docker image inspect "$LOCAL_IMAGE" >/dev/null 2>&1; then
    docker image rm -f "$LOCAL_IMAGE" >/dev/null 2>&1 || true
    log "已移除本地包装镜像：${LOCAL_IMAGE}"
  fi

  local should_purge="$DO_PURGE"
  if [ "$should_purge" -eq 0 ] && [ "$NON_INTERACTIVE" -eq 0 ] && { [ -t 0 ] || [ "$FORCE_MENU" -eq 1 ]; }; then
    printf '[agy-docker] 是否同时删除 %s（含 Google 登录态与用量账本）？[y/N]: ' "$AGY_DIR"
    local ans=""
    read -r ans || true
    case "$ans" in
      y|Y|yes|YES) should_purge=1 ;;
    esac
  fi

  if [ "$should_purge" -eq 1 ]; then
    if [ -d "$AGY_DIR" ]; then
      rm -rf "$AGY_DIR"
      log "已彻底删除 ${AGY_DIR}。"
    fi
  else
    log "已保留 ${AGY_DIR}。如需彻底清空请追加 --purge 或手动删除该目录。"
  fi
  log "卸载完成，已恢复原官方 SillyTavern 容器。"
}

cmd_status() {
  local container="${CONTAINER_NAME:-$SERVICE_NAME}"
  local cur_img="(未知)"
  local cur_status="(未知)"
  if docker inspect "$container" >/dev/null 2>&1; then
    cur_img="$(docker inspect "$container" --format '{{.Config.Image}}' 2>/dev/null || echo '(未知)')"
    cur_status="$(docker inspect "$container" --format '{{.State.Status}}' 2>/dev/null || echo '(未知)')"
  fi

  local agy_ver="(未安装/未启用)"
  if [ "$cur_status" = "running" ]; then
    agy_ver="$(docker exec "$container" agy --version 2>/dev/null || echo '(不可用)')"
  fi

  local health="(不可达)"
  # 优先容器内回环探测：即使酒馆开了 whitelistMode / basicAuthMode，status 也不会误报不可达。
  health="$(probe_plugin_health_in_container "$container" 2>/dev/null || true)"
  if [ -z "$health" ]; then
    local fallback_body=""
    fallback_body="$(curl -fsS --max-time 3 "http://127.0.0.1:${ST_PORT}${HEALTH_PATH}" 2>/dev/null || true)"
    if [ -n "$fallback_body" ]; then
      health="$fallback_body"
    else
      local host_code=""
      host_code="$(probe_host_http_code "http://127.0.0.1:${ST_PORT}/")"
      case "$host_code" in
        403) health="(不可达，但容器内自检通过；宿主机被默认 whitelistMode: true 白名单拦截，请把局域网/网桥 IP 加入 config/config.yaml 的 whitelist 或改用 basicAuthMode: true)" ;;
        401) health="(不可达，但容器内自检通过；宿主机被 basicAuthMode 密码保护拦截，浏览器访问时输入酒馆账号密码即可)" ;;
        *) health="(不可达)" ;;
      esac
    fi
  fi

  log "=== Antigravity Tavern Bridge Docker 状态 ==="
  print_docker_access_urls
  log "  容器名称：${container}（状态：${cur_status}）"
  log "  当前镜像：${cur_img}"
  log "  原始镜像：${BASE_IMAGE}"
  log "  隔离目录：${AGY_DIR}（存在：$([ -d "$AGY_DIR" ] && echo 是 || echo 否)）"
  log "  官方 CLI：${agy_ver}"
  log "  插件健康：${health}"
}

show_interactive_menu() {
  local container="${CONTAINER_NAME:-$SERVICE_NAME}"
  local cur_img="(未知)"
  local cur_status="(未知)"
  if docker inspect "$container" >/dev/null 2>&1; then
    cur_img="$(docker inspect "$container" --format '{{.Config.Image}}' 2>/dev/null || echo '(未知)')"
    cur_status="$(docker inspect "$container" --format '{{.State.Status}}' 2>/dev/null || echo '(未知)')"
  fi

  local bridge_state="未安装"
  if [ "$cur_img" = "$LOCAL_IMAGE" ] && [ "$cur_status" = "running" ]; then
    bridge_state="已开启（全挂载运行中）"
  elif [ -d "${AGY_DIR}/home" ]; then
    bridge_state="已暂停（登录态与账本已保留）"
  fi

  printf '\n'
  printf '======================================================\n'
  printf '  Antigravity Tavern Bridge — NAS Docker 运维菜单\n'
  printf '======================================================\n'
  printf '  容器名称：%s（状态：%s）\n' "$container" "$cur_status"
  printf '  桥接状态：%s\n' "$bridge_state"
  printf '  当前镜像：%s\n' "$cur_img"
  printf '  隔离目录：%s\n' "$AGY_DIR"
  printf -- '------------------------------------------------------\n'
  printf '  1) 安装 / 开启桥接（enable）\n'
  printf '  2) 暂停关闭并切回原官方镜像（disable）\n'
  printf '  3) 同步更新插件 / 重建底座（update）\n'
  printf '  4) 卸载桥接（uninstall）\n'
  printf '  5) 查看详细运行状态（status）\n'
  printf '  0) 退出\n'
  printf -- '------------------------------------------------------\n'

  local choice=""
  while true; do
    printf '请输入操作编号 [0-5]: '
    if ! read -r choice; then
      printf '\n'
      log "未检测到输入，已退出菜单。"
      exit 0
    fi
    choice="${choice#"${choice%%[![:space:]]*}"}"
    choice="${choice%"${choice##*[![:space:]]}"}"
    case "$choice" in
      1)
        ACTION="enable"
        return 0
        ;;
      2)
        ACTION="disable"
        return 0
        ;;
      3)
        ACTION="update"
        if [ "$DO_PULL" -eq 0 ] && [ "$NON_INTERACTIVE" -eq 0 ]; then
          printf '[agy-docker] 是否同时拉取最新官方 SillyTavern 基础镜像？[y/N]: '
          local pull_ans=""
          read -r pull_ans || true
          case "$pull_ans" in
            y|Y|yes|YES) DO_PULL=1 ;;
          esac
        fi
        return 0
        ;;
      4)
        ACTION="uninstall"
        return 0
        ;;
      5)
        ACTION="status"
        return 0
        ;;
      0)
        log "已退出。"
        exit 0
        ;;
      *)
        warn "无效编号：${choice:-（空）}，请输入 0-5 之间的数字。"
        ;;
    esac
  done
}

main() {
  parse_args "$@"
  # 兜底清理：无论成功失败，临时构建目录都不会残留在宿主机
  trap cleanup_build_workspace EXIT
  detect_docker_tools
  detect_container
  # 既有容器 / compose：100% 沿用原零污染叠加流程；完全未探测到且显式允许时才初始化新环境
  ensure_st_environment
  discover_environment

  if [ "$FORCE_MENU" -eq 1 ] || { [ "$ACTION_EXPLICIT" -eq 0 ] && [ "$NON_INTERACTIVE" -eq 0 ] && [ -t 0 ]; }; then
    show_interactive_menu
  fi

  case "$ACTION" in
    enable|update)
      cmd_enable_or_update
      ;;
    disable)
      cmd_disable
      ;;
    uninstall)
      cmd_uninstall
      ;;
    status)
      cmd_status
      ;;
    *)
      die "不支持的命令：${ACTION}"
      ;;
  esac
}

main "$@"
