#!/usr/bin/env bash
# Antigravity Tavern Linux 一键安装脚本（安全红线：不改官方 CLI 配置、不碰凭据、不改外部酒馆源码、卸载不删系统依赖）。
set -euo pipefail

DEFAULT_REPO_URL="https://github.com/Stalker457/antigravity-tavern-plugin.git"
DEFAULT_INSTALL_DIR="$HOME/antigravity-tavern-plugin"
PLUGIN_ID="antigravity-tavern-plugin"
GLOBAL_PLUGIN_DIR="$HOME/.gemini/config/plugins/$PLUGIN_ID"
MANAGED_PLUGIN_DATA="$HOME/.gemini/antigravity/plugin_data/$PLUGIN_ID"
CLI_PLUGIN_DATA="$HOME/.gemini/antigravity-cli/plugin_data/$PLUGIN_ID"
EXTERNAL_REGISTRY_FILE="$MANAGED_PLUGIN_DATA/external-st-roots.txt"

REPO_URL="${AGY_TAVERN_REPO_URL:-$DEFAULT_REPO_URL}"
INSTALL_DIR="${AGY_TAVERN_INSTALL_DIR:-$DEFAULT_INSTALL_DIR}"
INSTALL_DIR_EXPLICIT=0
if [ -n "${AGY_TAVERN_INSTALL_DIR:-}" ]; then
  INSTALL_DIR_EXPLICIT=1
fi
MODE="${AGY_TAVERN_MODE:-}"
HOST="127.0.0.1"
PORT=""
ST_ROOT="${AGY_TAVERN_ST_ROOT:-}"
PROXY_URL=""
START_NOW=0
NON_INTERACTIVE=0

info() { printf '[信息] %s\n' "$*"; }
ok() { printf '[完成] %s\n' "$*"; }
warn() { printf '[提示] %s\n' "$*" >&2; }
step() { printf '\n==> %s\n' "$*"; }
die() { printf '[错误] %s\n' "$*" >&2; exit 1; }

usage() {
  cat <<'EOF'
Antigravity Tavern Linux 一键安装脚本

用法:
  bash scripts/setup-linux.sh [选项]

模式:
  --mode <systemd|headless|external|toggle|update|uninstall>
                              执行模式。交互终端未指定时显示 1/2/3/4/5 菜单；
                              非交互环境（curl | bash）默认 headless。
  --toggle                    切换服务启停（运行中关闭，已关闭则打开）。
  --update                    等价于 --mode update（拉取最新代码、重新构建并原地同步已部署目标，不改动端口与存档）。
  --uninstall                 等价于 --mode uninstall（仅卸载本插件，绝不删 Node.js/Git/酒馆数据）。
  --start                     headless 模式安装完成后立即前台启动。
  --non-interactive, -y       不进行任何交互，模式默认 headless。
  -h, --help                  显示本帮助并退出。

路径与网络:
  --repo <url>                仓库地址（默认官方仓库，也可用 AGY_TAVERN_REPO_URL）。
  --dir <path>                安装目录（默认 $HOME/antigravity-tavern-plugin，
                              也可用 AGY_TAVERN_INSTALL_DIR）。
  --proxy <url>               为本次安装设置 HTTP(S)_PROXY，并设置本地 NO_PROXY。

监听与外部酒馆:
  --host <ip>                 监听地址（默认 127.0.0.1；0.0.0.0 有局域网风险）。
  --port <n>                  端口 1..65535（缺省由 Launcher 从 18765 自动避让）。
  --st-root <dir>             external / uninstall 模式可选：已有 SillyTavern 根目录
                              （省略时自动探测本机常见酒馆目录）。

示例:
  curl -fsSL https://raw.githubusercontent.com/Stalker457/antigravity-tavern-plugin/main/scripts/setup-linux.sh | bash
  bash scripts/setup-linux.sh --mode systemd --non-interactive
  bash scripts/setup-linux.sh --mode headless --start
  bash scripts/setup-linux.sh --mode external --st-root "$HOME/SillyTavern"
  bash scripts/setup-linux.sh --uninstall
EOF
}

parse_args() {
  while [ "$#" -gt 0 ]; do
    case "$1" in
      --mode|--repo|--dir|--host|--port|--st-root|--proxy)
        [ "$#" -ge 2 ] || die "参数 $1 缺少取值"
        case "$1" in
          --mode) MODE="$2" ;;
          --repo) REPO_URL="$2" ;;
          --dir) INSTALL_DIR="$2"; INSTALL_DIR_EXPLICIT=1 ;;
          --host) HOST="$2" ;;
          --port) PORT="$2" ;;
          --st-root) ST_ROOT="$2" ;;
          --proxy) PROXY_URL="$2" ;;
        esac
        shift 2 ;;
      --toggle) MODE="toggle"; shift ;;
      --update) MODE="update"; shift ;;
      --uninstall) MODE="uninstall"; shift ;;
      --start) START_NOW=1; shift ;;
      --non-interactive|-y) NON_INTERACTIVE=1; shift ;;
      -h|--help) usage; exit 0 ;;
      --) shift; break ;;
      -*) die "未知参数：$1（使用 --help 查看帮助）" ;;
      *) die "不支持的位置参数：$1（使用 --help 查看帮助）" ;;
    esac
  done
}

validate_port() {
  case "$1" in
    ''|*[!0-9]*) die "非法 --port：$1（必须是 1..65535 的整数）" ;;
  esac
  [ "${#1}" -le 5 ] || die "非法 --port：$1（必须是 1..65535 的整数）"
  if [ "$1" -lt 1 ] || [ "$1" -gt 65535 ]; then
    die "非法 --port：$1（必须是 1..65535 的整数）"
  fi
}

validate_common() {
  if [ -n "$MODE" ]; then
    case "$MODE" in
      headless|systemd|external|toggle|update|uninstall) ;;
      *) die "非法 --mode：$MODE（可选 systemd|headless|external|toggle|update|uninstall）" ;;
    esac
  fi
  [ -n "$REPO_URL" ] || die "--repo 不能为空"
  [ -n "$INSTALL_DIR" ] || die "--dir 不能为空"
  [ -n "$HOST" ] || die "--host 不能为空"
  if [ -n "$PORT" ]; then validate_port "$PORT"; fi
  case "$INSTALL_DIR" in
    /*) ;;
    *) INSTALL_DIR="$PWD/$INSTALL_DIR" ;;
  esac
}

is_port_in_use() {
  local p="$1"
  if command -v ss >/dev/null 2>&1; then
    ss -tln 2>/dev/null | awk 'NR>1 {print $4}' | grep -Eq ":${p}$" && return 0
  elif command -v lsof >/dev/null 2>&1; then
    lsof -iTCP:"$p" -sTCP:LISTEN -Pn >/dev/null 2>&1 && return 0
  elif command -v netstat >/dev/null 2>&1; then
    netstat -tln 2>/dev/null | awk '{print $4}' | grep -Eq "(:|\\.)${p}$" && return 0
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

resolve_standalone_port() {
  if [ "$NON_INTERACTIVE" -eq 1 ] || [ ! -t 0 ]; then
    if [ -z "$PORT" ]; then
      PORT="$(pick_random_high_port)"
    fi
    return 0
  fi

  if [ -n "$PORT" ]; then
    if ! is_port_in_use "$PORT"; then
      return 0
    fi
    warn "端口 $PORT 已被占用，请更换其他端口号。"
    PORT=""
  fi

  local input=""
  while true; do
    printf '请输入酒馆端口号 [1024-65535，直接回车随机分配高位端口]: '
    read -r input || input=""
    input="${input#"${input%%[![:space:]]*}"}"
    input="${input%"${input##*[![:space:]]}"}"
    if [ -z "$input" ]; then
      PORT="$(pick_random_high_port)"
      return 0
    fi
    if ! printf '%s' "$input" | grep -Eq '^[0-9]+$' || [ "$input" -lt 1 ] || [ "$input" -gt 65535 ]; then
      warn "端口号无效：$input（请输入 1..65535 之间的整数）。"
      continue
    fi
    if is_port_in_use "$input"; then
      warn "端口 $input 已被占用，请更换其他端口号。"
      continue
    fi
    PORT="$input"
    return 0
  done
}

validate_mode() {
  if [ "$START_NOW" -eq 1 ] && [ "$MODE" != "headless" ]; then
    warn "--start 仅对 headless 模式生效，当前模式为 $MODE，已忽略。"
    START_NOW=0
  fi
}

has_systemd_service() {
  command -v systemctl >/dev/null 2>&1 && [ -d /run/systemd/system ] && [ -f "$HOME/.config/systemd/user/agy-tavern.service" ]
}

find_bg_launcher_pid() {
  local pid_file="$MANAGED_PLUGIN_DATA/headless.pid"
  if [ -f "$pid_file" ]; then
    local saved=""
    saved="$(tr -dc '0-9' < "$pid_file" 2>/dev/null || true)"
    if [ -n "$saved" ] && kill -0 "$saved" 2>/dev/null; then
      printf '%s' "$saved"
      return 0
    fi
  fi
  if command -v pgrep >/dev/null 2>&1; then
    pgrep -f "dist/launcher/index.mjs" 2>/dev/null | head -n 1 || true
  fi
}

is_service_running() {
  if has_systemd_service; then
    systemctl --user is-active --quiet agy-tavern.service 2>/dev/null
    return $?
  fi
  [ -n "$(find_bg_launcher_pid)" ]
}

# 未指定 --mode 时：TTY 走数字菜单；管道 / -y / --non-interactive 默认 headless。
resolve_mode() {
  if [ -n "$MODE" ]; then return 0; fi
  if [ "$NON_INTERACTIVE" -eq 1 ] || [ ! -t 0 ]; then
    MODE="headless"
    info "未检测到交互式终端，默认使用 headless 模式（可用 --mode 指定其他模式）。"
    return 0
  fi
  local toggle_label="打开服务"
  if is_service_running; then toggle_label="关闭服务"; fi
  printf '\n请选择操作：\n'
  printf '  1) Antigravity CLI+SillyTavern独立安装（推荐）\n'
  printf '  2) 接入现有SillyTavern\n'
  printf '  3) %s\n' "$toggle_label"
  printf '  4) 更新本插件\n'
  printf '  5) 卸载本插件\n'
  printf '请输入 1/2/3/4/5 [默认 1]: '
  local choice=""
  read -r choice || choice=""
  case "$choice" in
    1|"") MODE="systemd" ;;
    2) MODE="external" ;;
    3) MODE="toggle" ;;
    4) MODE="update" ;;
    5) MODE="uninstall" ;;
    *) die "非法选择：$choice（请输入 1、2、3、4 或 5）" ;;
  esac
}

setup_proxy() {
  if [ -z "$PROXY_URL" ]; then return 0; fi
  export HTTP_PROXY="$PROXY_URL"
  export HTTPS_PROXY="$PROXY_URL"
  export http_proxy="$PROXY_URL"
  export https_proxy="$PROXY_URL"
  export NO_PROXY="localhost,127.0.0.1,::1"
  export no_proxy="localhost,127.0.0.1,::1"
  info "已启用安装代理：$PROXY_URL（NO_PROXY=localhost,127.0.0.1,::1）"
}

warn_public_host() {
  if [ "$HOST" = "0.0.0.0" ]; then
    warn "安全提醒：--host 0.0.0.0 会把服务暴露到所有网络接口（含局域网）。"
    warn "请开启酒馆 basicAuthMode（账号密码），或用防火墙限制来源 IP；切勿直接暴露到公网。"
  fi
}

run_sudo() {
  if [ "$(id -u)" -eq 0 ]; then
    "$@"
  elif command -v sudo >/dev/null 2>&1; then
    sudo "$@"
  else
    die "需要 root 权限执行：$*；请安装 sudo 或以 root 运行。"
  fi
}

is_debian_like() {
  [ -r /etc/os-release ] || return 1
  grep -Eqi '^(ID|ID_LIKE)=.*(debian|ubuntu)' /etc/os-release
}

apt_install() {
  is_debian_like || die "当前发行版不是 Debian/Ubuntu，请手动安装：$*"
  step "更新 APT 索引并安装：$*"
  run_sudo apt-get update
  run_sudo env DEBIAN_FRONTEND=noninteractive apt-get install -y "$@"
}

has_ca_certificates() {
  if command -v dpkg >/dev/null 2>&1; then
    dpkg -s ca-certificates >/dev/null 2>&1 && return 0
  fi
  [ -f /etc/ssl/certs/ca-certificates.crt ] || [ -f /etc/pki/tls/certs/ca-bundle.crt ]
}

ensure_basic_tools() {
  local missing=()
  command -v curl >/dev/null 2>&1 || missing+=("curl")
  command -v git >/dev/null 2>&1 || missing+=("git")
  has_ca_certificates || missing+=("ca-certificates")
  if [ "${#missing[@]}" -gt 0 ]; then apt_install "${missing[@]}"; fi
  command -v curl >/dev/null 2>&1 || die "curl 仍不可用，无法继续。"
  command -v git >/dev/null 2>&1 || die "git 仍不可用，无法继续。"
}

node_major() {
  command -v node >/dev/null 2>&1 || return 0
  local raw=""
  raw="$(node --version 2>/dev/null || true)"
  raw="${raw#v}"
  printf '%s' "${raw%%.*}"
}

ensure_node() {
  local major=""
  major="$(node_major)"
  case "$major" in ''|*[!0-9]*) major=0 ;; esac
  if [ "$major" -ge 20 ]; then
    ok "Node.js 已就绪：$(node --version)"
    return 0
  fi
  if command -v node >/dev/null 2>&1; then
    warn "检测到 Node.js $(node --version)，主版本低于 20。"
  else
    warn "未检测到 Node.js。"
  fi
  is_debian_like || die "需要 Node.js >= 20；请通过发行版包管理器或 https://nodejs.org 安装 Node 22 LTS 后重试。"
  step "通过 NodeSource 安装 Node.js 22 LTS"
  if ! curl -fsSL https://deb.nodesource.com/setup_22.x | run_sudo bash -; then
    die "NodeSource 安装脚本执行失败，请检查网络或 --proxy 设置。"
  fi
  run_sudo env DEBIAN_FRONTEND=noninteractive apt-get install -y nodejs
  major="$(node_major)"
  case "$major" in ''|*[!0-9]*) major=0 ;; esac
  [ "$major" -ge 20 ] || die "Node.js 安装后版本仍低于 20，请手动升级后重试。"
  command -v npm >/dev/null 2>&1 || die "未找到 npm，请检查 Node.js 安装是否完整。"
  ok "Node.js 已就绪：$(node --version)"
}

find_agy() {
  if command -v agy >/dev/null 2>&1; then command -v agy; return 0; fi
  if [ -x "$HOME/.local/bin/agy" ]; then printf '%s\n' "$HOME/.local/bin/agy"; return 0; fi
  if [ -x "$HOME/.agy/bin/agy" ]; then printf '%s\n' "$HOME/.agy/bin/agy"; return 0; fi
  return 1
}

ensure_agy() {
  # 官方安装器默认写入 ~/.local/bin 或 ~/.agy/bin；立刻补进当前进程 PATH。
  export PATH="$HOME/.local/bin:$HOME/.agy/bin:$PATH"
  local agy_bin=""
  agy_bin="$(find_agy || true)"
  if [ -z "$agy_bin" ]; then
    step "安装 Antigravity CLI (agy)"
    if ! curl -fsSL https://antigravity.google/cli/install.sh | bash; then
      die "Antigravity CLI 安装失败，请检查网络或 --proxy 设置。"
    fi
    export PATH="$HOME/.local/bin:$HOME/.agy/bin:$PATH"
    agy_bin="$(find_agy || true)"
  fi
  [ -n "$agy_bin" ] || die "安装完成后仍未找到 agy（已检查 PATH、~/.local/bin、~/.agy/bin）。"
  case ":$PATH:" in
    *":$(dirname "$agy_bin"):"*) ;;
    *) export PATH="$(dirname "$agy_bin"):$PATH" ;;
  esac
  # 当前 Shell 内立即验证，用户无需重开终端。
  if ! agy --version >/dev/null 2>&1; then
    die "agy 已找到（$agy_bin），但 agy --version 执行失败，请检查安装完整性。"
  fi
  local version=""
  version="$(agy --version 2>/dev/null | head -n 1 || true)"
  ok "Antigravity CLI 已就绪：${version:-$agy_bin}"
}

strip_path_quotes() {
  local raw="$1"
  raw="${raw#"${raw%%[![:space:]]*}"}"
  raw="${raw%"${raw##*[![:space:]]}"}"
  if [ "${#raw}" -ge 2 ]; then
    case "$raw" in
      \"*\") raw="${raw#\"}"; raw="${raw%\"}" ;;
      \'*\') raw="${raw#\'}"; raw="${raw%\'}" ;;
    esac
  fi
  if [ "$raw" = "~" ]; then
    raw="$HOME"
  elif [ "${raw#\~/}" != "$raw" ]; then
    raw="$HOME/${raw#\~/}"
  fi
  printf '%s' "$raw"
}

is_sillytavern_root() {
  local dir="$1"
  [ -d "$dir" ] || return 1
  if [ -f "$dir/package.json" ] && grep -Eqi '"name"[[:space:]]*:[[:space:]]*"sillytavern"' "$dir/package.json"; then
    return 0
  fi
  if [ -f "$dir/server.js" ] && [ -d "$dir/public" ] && { [ -d "$dir/data" ] || [ -d "$dir/default" ]; }; then
    return 0
  fi
  return 1
}

DISCOVERED_ST_DIRS=()

add_st_candidate() {
  local candidate="$1"
  [ -d "$candidate" ] || return 0
  local abs=""
  abs="$(cd "$candidate" 2>/dev/null && pwd -P || true)"
  [ -n "$abs" ] || return 0
  local managed_st="$MANAGED_PLUGIN_DATA/sillytavern"
  if [ "$abs" = "$managed_st" ] || { [ -d "$managed_st" ] && [ "$abs" -ef "$managed_st" ]; }; then return 0; fi
  local existing=""
  for existing in "${DISCOVERED_ST_DIRS[@]}"; do
    if [ "$existing" = "$abs" ] || [ "$existing" -ef "$abs" ]; then return 0; fi
  done
  if is_sillytavern_root "$abs"; then
    DISCOVERED_ST_DIRS+=("$abs")
  fi
}

discover_sillytavern_dirs() {
  DISCOVERED_ST_DIRS=()
  local c=""
  for c in \
    "$PWD" \
    "$PWD/SillyTavern" \
    "$HOME/SillyTavern" \
    "$HOME/sillytavern" \
    "/opt/SillyTavern" \
    "/opt/sillytavern" \
    "/srv/SillyTavern" \
    "/srv/sillytavern"; do
    add_st_candidate "$c"
  done
  if [ -d "$HOME" ]; then
    local child="" base="" lower=""
    for child in "$HOME"/*; do
      [ -d "$child" ] || continue
      base="$(basename "$child")"
      lower="$(printf '%s' "$base" | tr '[:upper:]' '[:lower:]')"
      case "$lower" in
        *silly*|*tavern*)
          add_st_candidate "$child"
          add_st_candidate "$child/SillyTavern"
          add_st_candidate "$child/sillytavern"
          ;;
      esac
    done
  fi
}

resolve_external_st_root() {
  if [ -n "$ST_ROOT" ]; then
    ST_ROOT="$(strip_path_quotes "$ST_ROOT")"
  else
    step "正在扫描本机已有的 SillyTavern 目录..."
    discover_sillytavern_dirs
    local count="${#DISCOVERED_ST_DIRS[@]}"
    if [ "$NON_INTERACTIVE" -eq 1 ] || [ ! -t 0 ]; then
      if [ "$count" -eq 1 ]; then
        ST_ROOT="${DISCOVERED_ST_DIRS[0]}"
        ok "已自动定位到唯一现有酒馆：$ST_ROOT"
      else
        die "external 模式必须提供 --st-root <dir>（未自动定位到唯一酒馆目录）"
      fi
    elif [ "$count" -gt 0 ]; then
      printf '\n检测到以下已有 SillyTavern 目录：\n'
      local idx=0
      while [ "$idx" -lt "$count" ]; do
        printf '  %d) %s\n' "$((idx + 1))" "${DISCOVERED_ST_DIRS[$idx]}"
        idx=$((idx + 1))
      done
      printf '  0) 手动输入其他酒馆根目录\n'
      printf '请选择要接入的酒馆编号 [默认 1]: '
      local pick=""
      read -r pick || pick=""
      if [ -z "$pick" ]; then pick="1"; fi
      if [ "$pick" = "0" ]; then
        printf '请输入现有 SillyTavern 根目录路径: '
        local manual=""
        read -r manual || manual=""
        ST_ROOT="$(strip_path_quotes "$manual")"
      else
        case "$pick" in
          ''|*[!0-9]*) die "非法编号：$pick" ;;
        esac
        if [ "$pick" -lt 1 ] || [ "$pick" -gt "$count" ]; then
          die "非法编号：$pick"
        fi
        ST_ROOT="${DISCOVERED_ST_DIRS[$((pick - 1))]}"
      fi
    else
      warn "未自动探测到现有 SillyTavern 目录，请手动输入路径。"
      printf '请输入现有 SillyTavern 根目录路径: '
      local manual=""
      read -r manual || manual=""
      ST_ROOT="$(strip_path_quotes "$manual")"
    fi
  fi

  [ -n "$ST_ROOT" ] || die "external 模式必须提供 --st-root <dir>"
  [ -d "$ST_ROOT" ] || die "外部酒馆目录不存在：$ST_ROOT"
  ST_ROOT="$(cd "$ST_ROOT" && pwd -P)"
  if ! is_sillytavern_root "$ST_ROOT"; then
    warn "该目录未检测到典型 SillyTavern 标识（package.json / server.js），将继续尝试按标准目录结构注入插件：$ST_ROOT"
  fi
}

record_external_st_root() {
  local target="$1"
  [ -n "$target" ] || return 0
  mkdir -p "$MANAGED_PLUGIN_DATA"
  if [ -f "$EXTERNAL_REGISTRY_FILE" ] && grep -Fxq "$target" "$EXTERNAL_REGISTRY_FILE" 2>/dev/null; then
    return 0
  fi
  printf '%s\n' "$target" >> "$EXTERNAL_REGISTRY_FILE"
}

ensure_external_enable_server_plugins() {
  local st_root="$1"
  local cfg=""
  if [ -f "$st_root/config.yaml" ]; then
    cfg="$st_root/config.yaml"
  elif [ -f "$st_root/config/config.yaml" ]; then
    cfg="$st_root/config/config.yaml"
  else
    warn "未在现有酒馆目录找到 config.yaml，请开启 enableServerPlugins: true 后重启酒馆。"
    return 0
  fi

  if grep -Eq '^[[:space:]]*enableServerPlugins[[:space:]]*:[[:space:]]*true([[:space:]]|$|#)' "$cfg"; then
    ok "已检测到现有酒馆 config.yaml 已开启 enableServerPlugins: true。"
    return 0
  fi

  if [ "$NON_INTERACTIVE" -eq 1 ] || [ ! -t 0 ]; then
    warn "检测到 config.yaml 未开启 enableServerPlugins: true，请手动改为 true 后重启酒馆。"
    return 0
  fi

  printf '检测到现有酒馆 config.yaml 未开启 enableServerPlugins: true，是否自动备份为 config.yaml.agy-bak 并开启？[Y/n]: '
  local ans=""
  read -r ans || ans=""
  case "$ans" in
    ""|y|Y|yes|YES)
      local bak="${cfg}.agy-bak"
      cp -f "$cfg" "$bak"
      local tmp="${cfg}.agy-tmp.$$"
      if grep -Eq '^[[:space:]]*enableServerPlugins[[:space:]]*:' "$cfg"; then
        awk '
          /^[[:space:]]*enableServerPlugins[[:space:]]*:/ {
            match($0, /^[[:space:]]*/)
            print substr($0, 1, RLENGTH) "enableServerPlugins: true"
            next
          }
          { print }
        ' "$cfg" > "$tmp"
      else
        cat "$cfg" > "$tmp"
        printf '\nenableServerPlugins: true\n' >> "$tmp"
      fi
      mv -f "$tmp" "$cfg"
      ok "已备份原配置至 $bak，并开启 enableServerPlugins: true。"
      ;;
    *)
      warn "已保持 config.yaml 原样不变；请手动开启 enableServerPlugins: true 后重启酒馆。"
      ;;
  esac
}

ensure_repo() {
  if [ -d "$INSTALL_DIR/.git" ]; then
    step "更新已有仓库：$INSTALL_DIR"
    if ! git -C "$INSTALL_DIR" pull --ff-only; then
      warn "git pull --ff-only 失败（本地修改或网络问题），继续使用当前代码；如需更新请先手动处理。"
    fi
    return 0
  fi
  if [ -e "$INSTALL_DIR" ] && [ -n "$(ls -A "$INSTALL_DIR" 2>/dev/null || true)" ]; then
    die "目标目录已存在且不是 Git 仓库：$INSTALL_DIR；请更换 --dir 或清理后重试。"
  fi
  step "克隆仓库：$REPO_URL"
  mkdir -p "$(dirname "$INSTALL_DIR")"
  git clone "$REPO_URL" "$INSTALL_DIR"
}

build_repo() {
  step "安装 npm 依赖（npm install）"
  if ! ( cd "$INSTALL_DIR" && npm install --no-audit --no-fund ); then
    die "npm install 失败，请检查上方日志。"
  fi
  step "编译项目（npm run build）"
  if ! ( cd "$INSTALL_DIR" && npm run build ); then
    die "npm run build 失败，请检查上方日志。"
  fi
  ok "项目编译完成"
}

run_install_only() {
  step "执行 Launcher 安装：node dist/launcher/index.mjs --install-only"
  if ! ( cd "$INSTALL_DIR" && node dist/launcher/index.mjs --install-only ); then
    die "Launcher 安装失败，请检查上方日志。"
  fi
}

write_start_script() {
  local start_script="$INSTALL_DIR/start-tavern.sh"
  local install_dir_q="" host_q="" port_arg=""
  printf -v install_dir_q '%q' "$INSTALL_DIR"
  printf -v host_q '%q' "$HOST"
  if [ -n "$PORT" ]; then port_arg=" --port $PORT"; fi
  cat > "$start_script" <<EOF
#!/usr/bin/env bash
set -euo pipefail

# 补齐 agy 安装目录，避免用户为 PATH 手动重开终端。
export PATH="\$HOME/.local/bin:\$HOME/.agy/bin:\$PATH"

cd $install_dir_q
exec node dist/launcher/index.mjs --headless-acp --host $host_q$port_arg "\$@"
EOF
  chmod +x "$start_script"
  ok "已生成启动脚本：$start_script"
}

detect_lan_ip() {
  local ip=""
  if command -v hostname >/dev/null 2>&1; then
    ip="$(hostname -I 2>/dev/null | awk '{for(i=1;i<=NF;i++) if ($i !~ /^127\./ && $i !~ /:/) {print $i; exit}}' || true)"
  fi
  if [ -z "$ip" ] && command -v ip >/dev/null 2>&1; then
    ip="$(ip -4 route get 1.1.1.1 2>/dev/null | awk '{for(i=1;i<=NF;i++) if ($i=="src") {print $(i+1); exit}}' || true)"
  fi
  printf '%s' "$ip"
}

read_external_st_port() {
  local st_root="$1"
  local cfg=""
  if [ -f "$st_root/config.yaml" ]; then
    cfg="$st_root/config.yaml"
  elif [ -f "$st_root/config/config.yaml" ]; then
    cfg="$st_root/config/config.yaml"
  fi
  local p=""
  if [ -n "$cfg" ]; then
    p="$(awk '/^[[:space:]]*port[[:space:]]*:/ { sub(/^[^:]*:[[:space:]]*/, ""); sub(/[[:space:]#].*$/, ""); if ($0 ~ /^[0-9]+$/) { print $0; exit } }' "$cfg" 2>/dev/null || true)"
  fi
  printf '%s' "${p:-8000}"
}

read_live_st_port() {
  local max_tries="${1:-0}"
  local i=0
  local p=""
  local rt=""
  while :; do
    for rt in "$MANAGED_PLUGIN_DATA/runtime.json" "$CLI_PLUGIN_DATA/runtime.json"; do
      if [ -f "$rt" ]; then
        p="$(grep -Eo '"stPort"[[:space:]]*:[[:space:]]*[0-9]+' "$rt" 2>/dev/null | grep -Eo '[0-9]+' | head -n 1 || true)"
        if [ -n "$p" ]; then
          printf '%s' "$p"
          return 0
        fi
      fi
    done
    if [ "$i" -ge "$max_tries" ]; then
      break
    fi
    i=$((i + 1))
    sleep 0.5
  done
  printf '%s' "${PORT:-18765}"
}

print_access_info() {
  local actual_port="${1:-${PORT:-18765}}"
  local show_host="$HOST"
  local lan_ip=""
  if [ "$show_host" = "0.0.0.0" ]; then
    show_host="127.0.0.1"
    lan_ip="$(detect_lan_ip)"
  fi
  printf '\n'
  ok "酒馆访问地址：http://${show_host}:${actual_port}/"
  if [ -n "$lan_ip" ]; then
    info "局域网访问地址：http://${lan_ip}:${actual_port}/"
  elif [ "$HOST" = "0.0.0.0" ]; then
    info "远程/局域网访问地址：http://<服务器IP>:${actual_port}/"
  fi
  info "首次登录：浏览器打开上方地址 -> 进入插件控制中心点击「网页登录」完成 Google 账号授权即可开聊。"
}

print_managed_paths() {
  cat <<EOF

安装位置汇总：
  插件目录：      $INSTALL_DIR
  独立酒馆程序：  $MANAGED_PLUGIN_DATA/sillytavern
  独立酒馆数据：  $MANAGED_PLUGIN_DATA/tavern-data（角色卡 / 聊天记录在此目录）
EOF
}

print_headless_guide() {
  local guide_host="$HOST"
  local guide_port="${PORT:-18765}"
  if [ "$guide_host" = "0.0.0.0" ]; then guide_host="127.0.0.1"; fi
  cat <<EOF

启动方式（前台）：
  $INSTALL_DIR/start-tavern.sh

首次网页登录：
  1. 浏览器打开 http://$guide_host:$guide_port/
  2. 插件已自动开启默认 ACP 模式并自动连接 API。
  3. 点击插件控制中心的「网页登录」完成个人 Google 账号授权即可开聊。
EOF
  print_managed_paths
}

mode_headless() {
  run_install_only
  write_start_script
  if [ "$START_NOW" -eq 1 ]; then
    print_managed_paths
    step "前台启动 agy-tavern（Ctrl+C 停止）"
    exec "$INSTALL_DIR/start-tavern.sh"
  fi
  print_headless_guide
  ok "headless 模式安装完成"
}

write_systemd_unit() {
  local unit_file="$HOME/.config/systemd/user/agy-tavern.service"
  mkdir -p "$HOME/.config/systemd/user"
  cat > "$unit_file" <<EOF
[Unit]
Description=Antigravity Tavern (headless ACP launcher)
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
ExecStart=$INSTALL_DIR/start-tavern.sh
Restart=on-failure
RestartSec=3

[Install]
WantedBy=default.target
EOF
  chmod 644 "$unit_file"
  ok "已写入 systemd 用户服务：$unit_file"
}

degrade_systemd() {
  warn "$1"
  warn "已跳过 systemd 注册，安装本身已完成。"
  warn "请改用前台启动：$INSTALL_DIR/start-tavern.sh"
}

write_standalone_st_script() {
  local st_port="${1:-18765}"
  local st_dir="$MANAGED_PLUGIN_DATA/sillytavern"
  local data_dir="$MANAGED_PLUGIN_DATA/tavern-data"
  local cfg_file="$MANAGED_PLUGIN_DATA/config.yaml"
  local out_script="$MANAGED_PLUGIN_DATA/start-sillytavern.sh"
  local st_dir_q="" data_dir_q="" cfg_arg=""
  printf -v st_dir_q '%q' "$st_dir"
  printf -v data_dir_q '%q' "$data_dir"
  if [ -f "$cfg_file" ]; then
    local cfg_q=""
    printf -v cfg_q '%q' "$cfg_file"
    cfg_arg=" --configPath $cfg_q"
  fi
  cat > "$out_script" <<EOF
#!/usr/bin/env bash
set -euo pipefail

cd $st_dir_q
exec node server.js$cfg_arg --dataRoot $data_dir_q --port $st_port "\$@"
EOF
  chmod +x "$out_script"
  ok "已生成纯官方酒馆启动脚本：$out_script"
}

start_standalone_st_systemd() {
  local out_script="$MANAGED_PLUGIN_DATA/start-sillytavern.sh"
  local standalone_unit="$HOME/.config/systemd/user/sillytavern-standalone.service"
  mkdir -p "$HOME/.config/systemd/user"
  cat > "$standalone_unit" <<EOF
[Unit]
Description=SillyTavern Standalone (without Antigravity plugin)
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
ExecStart=$out_script
Restart=on-failure
RestartSec=3

[Install]
WantedBy=default.target
EOF
  chmod 644 "$standalone_unit"
  if systemctl --user daemon-reload && systemctl --user enable --now sillytavern-standalone.service; then
    ok "已无缝切换为纯官方 SillyTavern 服务：sillytavern-standalone.service（不含本插件）"
    return 0
  fi
  return 1
}

stop_standalone_st_systemd() {
  local standalone_unit="$HOME/.config/systemd/user/sillytavern-standalone.service"
  if [ -f "$standalone_unit" ]; then
    if command -v systemctl >/dev/null 2>&1 && [ -d /run/systemd/system ]; then
      systemctl --user disable --now sillytavern-standalone.service >/dev/null 2>&1 || true
      rm -f "$standalone_unit"
      systemctl --user daemon-reload >/dev/null 2>&1 || true
    else
      rm -f "$standalone_unit"
    fi
    ok "已移除纯酒馆服务：$standalone_unit"
  fi
}

mode_systemd() {
  run_install_only
  write_start_script
  stop_standalone_st_systemd
  write_systemd_unit
  if ! command -v systemctl >/dev/null 2>&1 || [ ! -d /run/systemd/system ]; then
    degrade_systemd "当前环境未启用 systemd（WSL2 / 容器中较常见）。"
    print_access_info "${PORT:-18765}"
    print_managed_paths
    return 0
  fi
  step "注册并启动用户级 systemd 服务"
  local live_port="${PORT:-18765}"
  if systemctl --user daemon-reload && systemctl --user enable --now agy-tavern.service; then
    ok "systemd 用户服务已启动：agy-tavern.service"
    systemctl --user --no-pager status agy-tavern.service || true
    live_port="$(read_live_st_port "${AGY_TAVERN_PORT_WAIT_TRIES:-6}")"
    print_access_info "$live_port"
    info "查看运行日志：journalctl --user -u agy-tavern.service -f"
    info "启停服务：再次运行本脚本选择 3（关闭服务 / 打开服务）"
  else
    degrade_systemd "systemctl --user 启用服务失败。"
    print_access_info "$live_port"
  fi
  print_managed_paths
  ok "systemd 模式安装完成"
}

mode_external() {
  step "导出插件到现有酒馆：$ST_ROOT"
  if ! ( cd "$INSTALL_DIR" && node scripts/export-st-bundle.mjs --st-root "$ST_ROOT" ); then
    die "导出插件失败，请检查上方日志。"
  fi
  record_external_st_root "$ST_ROOT"
  ensure_external_enable_server_plugins "$ST_ROOT"
  local ext_port=""
  ext_port="$(read_external_st_port "$ST_ROOT")"
  cat <<EOF

导出完成。请重启外部 SillyTavern 使插件生效：
  - 服务端插件：$ST_ROOT/plugins/agy-tavern-bridge/index.mjs
  - 前端扩展：  $ST_ROOT/data/default-user/extensions/agy-tavern-bridge-ui
  - 酒馆访问地址：http://127.0.0.1:${ext_port}/（重启现有酒馆后打开）
  1. 停止当前 SillyTavern 进程并重新启动；
  2. 浏览器打开 http://127.0.0.1:${ext_port}/ 进入插件控制中心，点击「网页登录」完成个人 Google 账号授权即可开聊。
EOF
  ok "external 模式导出完成"
}

remove_path_if_present() {
  local target="$1"
  [ -n "$target" ] || return 1
  if [ -e "$target" ] || [ -L "$target" ]; then
    rm -rf "$target"
    ok "已移除：$target"
    return 0
  fi
  return 1
}

mode_uninstall() {
  step "卸载 Antigravity Tavern Plugin"
  local removed_any=0
  local was_running=0
  local prev_port=""
  if is_service_running; then
    was_running=1
  fi
  prev_port="$(read_live_st_port 0)"

  # 1. 停用并删除用户级 systemd 服务与后台进程（如有）。
  local unit_file="$HOME/.config/systemd/user/agy-tavern.service"
  if [ -f "$unit_file" ]; then
    if command -v systemctl >/dev/null 2>&1 && [ -d /run/systemd/system ]; then
      systemctl --user disable --now agy-tavern.service >/dev/null 2>&1 || true
      rm -f "$unit_file"
      systemctl --user daemon-reload >/dev/null 2>&1 || true
    else
      rm -f "$unit_file"
    fi
    ok "已移除：$unit_file"
    removed_any=1
  fi
  local bg_pid=""
  bg_pid="$(find_bg_launcher_pid)"
  if [ -n "$bg_pid" ]; then
    kill "$bg_pid" 2>/dev/null || true
    rm -f "$MANAGED_PLUGIN_DATA/headless.pid"
    ok "已停止后台启动器进程（PID $bg_pid）"
    removed_any=1
  fi

  # 2. 移除 Antigravity 全局插件目录（仅本插件自身子目录，绝不碰其他配置）。
  if remove_path_if_present "$GLOBAL_PLUGIN_DIR"; then removed_any=1; fi

  # 3. 仅移除已接入外部酒馆里的两个本插件目录。
  local ext_roots=()
  if [ -f "$EXTERNAL_REGISTRY_FILE" ]; then
    local line=""
    while IFS= read -r line || [ -n "$line" ]; do
      line="$(strip_path_quotes "$line")"
      [ -n "$line" ] && ext_roots+=("$line")
    done < "$EXTERNAL_REGISTRY_FILE"
  fi
  if [ -n "$ST_ROOT" ]; then
    ext_roots+=("$(strip_path_quotes "$ST_ROOT")")
  fi
  local st_dir=""
  for st_dir in "${ext_roots[@]}"; do
    if remove_path_if_present "$st_dir/plugins/agy-tavern-bridge"; then removed_any=1; fi
    if remove_path_if_present "$st_dir/data/default-user/extensions/agy-tavern-bridge-ui"; then removed_any=1; fi
  done
  if remove_path_if_present "$EXTERNAL_REGISTRY_FILE"; then removed_any=1; fi

  # 4. 检测是否通过方式 1 独立安装了托管酒馆（默认保留；交互模式询问是否连同独立酒馆一起卸载）。
  local has_managed_st=0
  if [ -d "$MANAGED_PLUGIN_DATA/sillytavern" ] || [ -d "$MANAGED_PLUGIN_DATA/tavern-data" ]; then
    has_managed_st=1
  fi
  local keep_managed_st=1
  if [ "${AGY_TAVERN_REMOVE_MANAGED_ST:-0}" = "1" ]; then
    keep_managed_st=0
  elif [ "$has_managed_st" -eq 1 ] && [ "$NON_INTERACTIVE" -eq 0 ] && [ -t 0 ]; then
    printf '\n检测到通过方式 1 独立安装的 SillyTavern（含角色卡与聊天记录：%s）。\n' "$MANAGED_PLUGIN_DATA"
    printf '是否保留该独立酒馆？[Y/n，默认保留]: '
    local keep_ans=""
    read -r keep_ans || keep_ans=""
    case "$keep_ans" in
      n|N|no|NO) keep_managed_st=0 ;;
      *) keep_managed_st=1 ;;
    esac
  fi

  if [ "$has_managed_st" -eq 1 ] && [ "$keep_managed_st" -eq 0 ]; then
    stop_standalone_st_systemd
    if remove_path_if_present "$MANAGED_PLUGIN_DATA"; then removed_any=1; fi
    if remove_path_if_present "$CLI_PLUGIN_DATA"; then removed_any=1; fi
  else
    local data_dir=""
    for data_dir in "$MANAGED_PLUGIN_DATA" "$CLI_PLUGIN_DATA"; do
      if remove_path_if_present "$data_dir/sillytavern/plugins/agy-tavern-bridge"; then removed_any=1; fi
      if remove_path_if_present "$data_dir/tavern-data/default-user/extensions/agy-tavern-bridge-ui"; then removed_any=1; fi
    done
    rm -f "$MANAGED_PLUGIN_DATA/runtime.json" "$MANAGED_PLUGIN_DATA/headless.pid" 2>/dev/null || true
  fi

  # 5. 移除插件仓库安装目录（仅确认含 plugin.json 或 setup-linux.sh 时才删）。
  if [ -d "$INSTALL_DIR" ]; then
    if [ -f "$INSTALL_DIR/plugin.json" ] || [ -f "$INSTALL_DIR/scripts/setup-linux.sh" ]; then
      case "$PWD" in
        "$INSTALL_DIR"|"$INSTALL_DIR"/*) cd "$HOME" || true ;;
      esac
      if remove_path_if_present "$INSTALL_DIR"; then removed_any=1; fi
    else
      warn "跳过删除目录（未识别为本插件仓库目录）：$INSTALL_DIR"
    fi
  fi

  if [ "$removed_any" -eq 0 ]; then
    info "未检测到可移除的插件残留文件。"
  fi

  if [ "$has_managed_st" -eq 1 ] && [ "$keep_managed_st" -eq 0 ]; then
    ok "卸载完成！已连同独立安装的 SillyTavern 一并移除。"
  else
    ok "卸载完成！"
    if [ "$has_managed_st" -eq 1 ] && [ -f "$MANAGED_PLUGIN_DATA/sillytavern/server.js" ]; then
      write_standalone_st_script "$prev_port"
      if [ "$was_running" -eq 1 ] && command -v systemctl >/dev/null 2>&1 && [ -d /run/systemd/system ]; then
        if start_standalone_st_systemd; then
          ok "纯官方酒馆访问地址：http://127.0.0.1:${prev_port}/（刷新页面即可继续使用，插件已彻底移除）"
          info "如需停用该纯酒馆服务：systemctl --user disable --now sillytavern-standalone.service"
        else
          info "如需脱离插件继续使用保留的独立酒馆，请运行：$MANAGED_PLUGIN_DATA/start-sillytavern.sh"
        fi
      else
        info "如需脱离插件继续使用保留的独立酒馆，请运行：$MANAGED_PLUGIN_DATA/start-sillytavern.sh（地址：http://127.0.0.1:${prev_port}/）"
      fi
    fi
    if [ -d "$MANAGED_PLUGIN_DATA/tavern-data" ]; then
      info "独立酒馆数据目录已原样保留：$MANAGED_PLUGIN_DATA/tavern-data"
    fi
  fi
}

mode_toggle() {
  if has_systemd_service; then
    if systemctl --user is-active --quiet agy-tavern.service 2>/dev/null; then
      step "正在关闭服务（agy-tavern.service）"
      systemctl --user stop agy-tavern.service
      ok "服务已关闭（agy-tavern.service）"
    else
      step "正在打开服务（agy-tavern.service）"
      systemctl --user start agy-tavern.service
      ok "服务已打开（agy-tavern.service）"
      local live_port=""
      live_port="$(read_live_st_port "${AGY_TAVERN_PORT_WAIT_TRIES:-6}")"
      print_access_info "$live_port"
    fi
    return 0
  fi

  local pid=""
  pid="$(find_bg_launcher_pid)"
  if [ -n "$pid" ]; then
    step "正在关闭后台服务（PID $pid）"
    kill "$pid" 2>/dev/null || true
    rm -f "$MANAGED_PLUGIN_DATA/headless.pid"
    ok "服务已关闭（PID $pid）"
    return 0
  fi

  if [ -x "$INSTALL_DIR/start-tavern.sh" ]; then
    step "正在后台打开服务：$INSTALL_DIR/start-tavern.sh"
    mkdir -p "$MANAGED_PLUGIN_DATA"
    nohup "$INSTALL_DIR/start-tavern.sh" >"$MANAGED_PLUGIN_DATA/launcher-bg.log" 2>&1 </dev/null &
    local new_pid="$!"
    printf '%s\n' "$new_pid" > "$MANAGED_PLUGIN_DATA/headless.pid"
    ok "服务已打开（PID $new_pid，日志：$MANAGED_PLUGIN_DATA/launcher-bg.log）"
    local bg_port=""
    bg_port="$(read_live_st_port "${AGY_TAVERN_PORT_WAIT_TRIES:-6}")"
    print_access_info "$bg_port"
    return 0
  fi

  die "未检测到已安装的服务，请先选择 1 完成安装。"
}

is_plugin_repo_dir() {
  local dir="$1"
  [ -n "$dir" ] && [ -d "$dir" ] && [ -f "$dir/package.json" ] && [ -f "$dir/plugin.json" ]
}

resolve_update_repo_dir() {
  if [ "$INSTALL_DIR_EXPLICIT" -eq 1 ]; then
    if is_plugin_repo_dir "$INSTALL_DIR"; then
      printf '%s' "$INSTALL_DIR"
      return 0
    fi
    return 1
  fi
  local script_src="${BASH_SOURCE[0]:-}"
  if [ -n "$script_src" ] && [ -f "$script_src" ]; then
    local script_dir=""
    script_dir="$(cd "$(dirname "$script_src")" 2>/dev/null && pwd -P || true)"
    if [ -n "$script_dir" ]; then
      local script_parent=""
      script_parent="$(cd "$script_dir/.." 2>/dev/null && pwd -P || true)"
      if is_plugin_repo_dir "$script_parent"; then
        printf '%s' "$script_parent"
        return 0
      fi
    fi
  fi
  if is_plugin_repo_dir "$PWD"; then
    printf '%s' "$PWD"
    return 0
  fi
  if is_plugin_repo_dir "$INSTALL_DIR"; then
    printf '%s' "$INSTALL_DIR"
    return 0
  fi
  return 1
}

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

mode_update() {
  setup_proxy
  step "更新 Antigravity Tavern Plugin"
  local resolved_repo=""
  if ! resolved_repo="$(resolve_update_repo_dir)"; then
    die "未检测到已安装的插件仓库目录：$INSTALL_DIR。请先选择 1 或 2 完成安装，或通过 --dir 指定已有仓库路径。"
  fi
  INSTALL_DIR="$resolved_repo"
  info "插件仓库：$INSTALL_DIR"

  ensure_basic_tools
  ensure_node
  ensure_agy

  step "正在检查本地版本与远程仓库最新版本..."
  local local_ver="" local_sha="" local_label="" deployed_ver=""
  local_ver="$(read_json_version_from_file "$INSTALL_DIR/package.json")"
  if [ -z "$local_ver" ]; then
    local_ver="$(read_json_version_from_file "$INSTALL_DIR/plugin.json")"
  fi
  local_sha="$(git_short_commit "$INSTALL_DIR" "HEAD")"
  local_label="$(format_version_label "$local_ver" "$local_sha")"
  if [ -f "$GLOBAL_PLUGIN_DIR/plugin.json" ]; then
    deployed_ver="$(read_json_version_from_file "$GLOBAL_PLUGIN_DIR/plugin.json")"
  fi

  local fetch_ok=0 upstream_ref="" remote_ver="" remote_sha="" remote_label="未知" behind_count=0
  if [ -d "$INSTALL_DIR/.git" ]; then
    if git -C "$INSTALL_DIR" fetch --quiet 2>/dev/null; then
      fetch_ok=1
    fi
    upstream_ref="$(git -C "$INSTALL_DIR" rev-parse --abbrev-ref --symbolic-full-name '@{u}' 2>/dev/null || true)"
    if [ -z "$upstream_ref" ] && git -C "$INSTALL_DIR" rev-parse --verify origin/main >/dev/null 2>&1; then
      upstream_ref="origin/main"
    fi
    if [ -n "$upstream_ref" ]; then
      remote_sha="$(git_short_commit "$INSTALL_DIR" "$upstream_ref")"
      local remote_pkg=""
      remote_pkg="$(git -C "$INSTALL_DIR" show "${upstream_ref}:package.json" 2>/dev/null || true)"
      remote_ver="$(read_json_version_from_text "$remote_pkg")"
      remote_label="$(format_version_label "$remote_ver" "$remote_sha")"
      local raw_behind=""
      raw_behind="$(git -C "$INSTALL_DIR" rev-list --count "HEAD..${upstream_ref}" 2>/dev/null || true)"
      case "$raw_behind" in
        ''|*[!0-9]*) behind_count=0 ;;
        *) behind_count="$raw_behind" ;;
      esac
    fi
  fi

  printf '\n'
  info "本地仓库版本：${local_label}"
  if [ -n "$deployed_ver" ]; then
    info "当前已部署版本：v${deployed_ver}"
  fi
  if [ "$remote_label" != "未知" ]; then
    if [ "$behind_count" -gt 0 ]; then
      info "仓库最新版本：${remote_label}（落后 ${behind_count} 个提交）"
    else
      info "仓库最新版本：${remote_label}"
    fi
  else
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
    printf '\n'
    if [ "$has_update" -eq 1 ]; then
      printf '检测到新版本或待同步变更，是否立即更新？[Y/n]: '
      read -r confirm_ans || confirm_ans=""
      case "$confirm_ans" in
        n|N|no|NO)
          info "已取消更新，未做任何改动。"
          wait_for_exit_confirm
          return 0
          ;;
      esac
    elif [ "$fetch_ok" -eq 1 ]; then
      ok "当前已是最新版本：${local_label}"
      printf '当前已是最新版本，是否仍要强制重新构建并同步？[y/N]: '
      read -r confirm_ans || confirm_ans=""
      case "$confirm_ans" in
        y|Y|yes|YES) ;;
        *)
          info "已取消更新，未做任何改动。"
          wait_for_exit_confirm
          return 0
          ;;
      esac
    else
      printf '未能连接远程仓库检查更新，是否基于当前本地代码重新构建并同步？[Y/n]: '
      read -r confirm_ans || confirm_ans=""
      case "$confirm_ans" in
        n|N|no|NO)
          info "已取消更新，未做任何改动。"
          wait_for_exit_confirm
          return 0
          ;;
      esac
    fi
  fi

  if [ -d "$INSTALL_DIR/.git" ]; then
    step "拉取最新代码：$INSTALL_DIR"
    if ! git -C "$INSTALL_DIR" pull --ff-only; then
      warn "git pull --ff-only 失败（本地修改或网络问题），继续基于当前代码构建更新。"
    fi
  fi

  build_repo

  local updated_any=0
  local updated_global=0

  # 1. Antigravity 全局插件目录（如有）
  if [ -d "$GLOBAL_PLUGIN_DIR" ]; then
    step "同步 Antigravity 全局插件目录：$GLOBAL_PLUGIN_DIR"
    if ! ( cd "$INSTALL_DIR" && npm run deploy ); then
      die "npm run deploy 失败，请检查上方日志。"
    fi
    ok "已完成 Antigravity 全局插件更新。"
    updated_global=1
    updated_any=1
  fi

  # 2. 独立托管 SillyTavern（保留原端口、start-tavern.sh 与存档）
  if [ -d "$MANAGED_PLUGIN_DATA/sillytavern" ] || [ -d "$CLI_PLUGIN_DATA/sillytavern" ]; then
    if [ "$updated_global" -eq 0 ]; then
      step "同步独立托管 SillyTavern 插件产物（不改动端口与存档）"
      run_install_only
    fi
    updated_any=1

    if has_systemd_service && systemctl --user is-active --quiet agy-tavern.service 2>/dev/null; then
      step "重启运行中的 systemd 服务：agy-tavern.service"
      systemctl --user restart agy-tavern.service
      ok "已完成独立托管 SillyTavern 插件更新并重启服务。"
      local live_port=""
      live_port="$(read_live_st_port "${AGY_TAVERN_PORT_WAIT_TRIES:-6}")"
      print_access_info "$live_port"
    else
      local bg_pid=""
      bg_pid="$(find_bg_launcher_pid)"
      if [ -n "$bg_pid" ]; then
        step "重启运行中的后台服务（旧 PID $bg_pid）"
        kill "$bg_pid" 2>/dev/null || true
        rm -f "$MANAGED_PLUGIN_DATA/headless.pid"
        if [ -x "$INSTALL_DIR/start-tavern.sh" ]; then
          mkdir -p "$MANAGED_PLUGIN_DATA"
          nohup "$INSTALL_DIR/start-tavern.sh" >"$MANAGED_PLUGIN_DATA/launcher-bg.log" 2>&1 </dev/null &
          local new_pid="$!"
          printf '%s\n' "$new_pid" > "$MANAGED_PLUGIN_DATA/headless.pid"
          ok "已完成独立托管 SillyTavern 插件更新并重启后台服务（PID $new_pid）。"
          local bg_port=""
          bg_port="$(read_live_st_port "${AGY_TAVERN_PORT_WAIT_TRIES:-6}")"
          print_access_info "$bg_port"
        else
          ok "已完成独立托管 SillyTavern 插件更新，请重新启动服务。"
        fi
      else
        ok "已完成独立托管 SillyTavern 插件更新（服务当前未运行，随时可选择 3 或运行 $INSTALL_DIR/start-tavern.sh 启动）。"
      fi
    fi
  fi

  # 3. 已接入的外部 SillyTavern（逐个同步最新产物）
  local ext_roots=()
  local ext_seen=""
  if [ -f "$EXTERNAL_REGISTRY_FILE" ]; then
    local line=""
    while IFS= read -r line || [ -n "$line" ]; do
      line="$(strip_path_quotes "$line")"
      if [ -n "$line" ]; then
        case "$ext_seen" in
          *"|$line|"*) ;;
          *) ext_seen="${ext_seen}|$line|"; ext_roots+=("$line") ;;
        esac
      fi
    done < "$EXTERNAL_REGISTRY_FILE"
  fi
  if [ -n "$ST_ROOT" ]; then
    local explicit_st=""
    explicit_st="$(strip_path_quotes "$ST_ROOT")"
    if [ -n "$explicit_st" ]; then
      case "$ext_seen" in
        *"|$explicit_st|"*) ;;
        *) ext_seen="${ext_seen}|$explicit_st|"; ext_roots+=("$explicit_st") ;;
      esac
    fi
  fi

  local st_dir=""
  for st_dir in "${ext_roots[@]}"; do
    if [ ! -d "$st_dir" ]; then
      warn "跳过已不存在的外部酒馆路径：$st_dir"
      continue
    fi
    step "同步已接入的外部酒馆：$st_dir"
    if ! ( cd "$INSTALL_DIR" && node scripts/export-st-bundle.mjs --st-root "$st_dir" ); then
      die "导出插件到外部酒馆失败：$st_dir"
    fi
    ok "已完成外部酒馆插件更新：$st_dir（请重启该酒馆使其生效）。"
    updated_any=1
  done

  local after_ver="" after_sha="" after_label=""
  after_ver="$(read_json_version_from_file "$INSTALL_DIR/package.json")"
  if [ -z "$after_ver" ]; then
    after_ver="$(read_json_version_from_file "$INSTALL_DIR/plugin.json")"
  fi
  after_sha="$(git_short_commit "$INSTALL_DIR" "HEAD")"
  after_label="$(format_version_label "$after_ver" "$after_sha")"

  if [ "$updated_any" -eq 0 ]; then
    warn "插件仓库已完成拉取与编译，但未检测到已部署目标；如需部署请重新运行脚本选择 1 或 2。"
  fi
  printf '\n'
  ok "================ 插件更新成功 ================"
  if [ "$local_label" != "$after_label" ]; then
    ok "更新成功！版本：${local_label} -> ${after_label}（当前运行版本：${after_label}）"
  else
    ok "同步完成！当前版本：${after_label}"
  fi
  wait_for_exit_confirm
}

main() {
  parse_args "$@"
  validate_common
  resolve_mode
  validate_mode

  if [ "$MODE" = "toggle" ]; then
    mode_toggle
    return 0
  fi

  if [ "$MODE" = "update" ]; then
    mode_update
    return 0
  fi

  if [ "$MODE" = "uninstall" ]; then
    mode_uninstall
    return 0
  fi

  if [ "$MODE" = "external" ]; then
    resolve_external_st_root
  else
    resolve_standalone_port
  fi

  setup_proxy
  warn_public_host
  printf '\n== Antigravity Tavern Linux 一键安装 ==\n'
  info "模式：$MODE"
  info "仓库：$REPO_URL"
  info "目录：$INSTALL_DIR"
  if [ -n "$PORT" ]; then info "监听：$HOST:$PORT"; else info "监听：$HOST（端口由 Launcher 自动选择）"; fi
  ensure_basic_tools
  ensure_node
  ensure_agy
  ensure_repo
  build_repo
  case "$MODE" in
    headless) mode_headless ;;
    systemd) mode_systemd ;;
    external) mode_external ;;
    *) die "未知模式：$MODE" ;;
  esac
}

main "$@"
