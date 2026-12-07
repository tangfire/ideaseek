#!/usr/bin/env bash
# IdeaSeek one-command setup: clone → run this → ideaseek is globally available.
#
# Installs everything npm cannot provide: LaTeX (paper compile), Python
# (experiments), and an SVG→PDF converter (deterministic figures). Then links
# the CLI globally so `ideaseek` works from any directory.
set -euo pipefail

RED='\033[0;31m'
GREEN='\033[0;32m'
YELLOW='\033[1;33m'
NC='\033[0m'

info()  { echo -e "${GREEN}[ok]${NC} $1"; }
warn()  { echo -e "${YELLOW}[!]${NC} $1"; }
fail()  { echo -e "${RED}[✗]${NC} $1"; }
step()  { echo -e "\n${GREEN}==>${NC} $1"; }
# 分步计时：DSW 实例几小时一换，安装慢必须能归因而不是靠猜。
# 每个阶段结束打印 "[time] <phase>: Ns"，末尾给 total。
PHASE_NAME=""
PHASE_T=0
phase() {
  local now=$SECONDS
  if [ -n "$PHASE_NAME" ]; then
    echo -e "${GREEN}[time]${NC} $PHASE_NAME: $((now - PHASE_T))s"
  fi
  PHASE_NAME="$1"
  PHASE_T=$now
}

# 脚本内的 PATH 导出只对本进程生效；把目录持久化进 bashrc，用户下个
# shell 才找得到（DSW 等镜像的 shell PATH 甚至可能没有 /usr/local/bin
# ——表现为每次新 shell 都"node not found"、bootstrap 反复重跑）。
# 决策只看 rc 内容、不看当前进程 PATH：进程里"有"≠新 shell 能解析到
# ——nvm 会在新 shell 启动时把自带 node 插到 /usr/local/bin 前面，
# 以进程 PATH 为准则会漏写 rc（doctor 永远报 node 版本错的根因）。
ensure_persistent_path() {
  local dir="$1" rc="$HOME/.bashrc"
  grep -qF "export PATH=\"$dir:" "$rc" 2>/dev/null ||
    echo "export PATH=\"$dir:\$PATH\"" >> "$rc"
}
persist_link() {
  local name="$1" src dest_dir
  src="$(npm prefix -g)/bin/$name"
  [ -e "$src" ] || return 1
  dest_dir=/usr/local/bin
  if [ ! -w /usr/local/bin ] 2>/dev/null; then
    dest_dir="$HOME/.local/bin"
    mkdir -p "$dest_dir"
  fi
  # 先持久化再入进程 PATH：ensure 只认 rc 内容，先入 PATH 也不影响写 rc，
  # 但顺序颠倒过一次会让 ensure 永远跳过（I5 的复发根因之一）。
  ensure_persistent_path "$dest_dir"
  ln -sf "$src" "$dest_dir/$name"
  case ":$PATH:" in *":$dest_dir:"*) ;; *) export PATH="$dest_dir:$PATH" ;; esac
  return 0
}

# --- Platform detection ---
OS="$(uname -s 2>/dev/null || echo Windows)"
IS_WSL=false
case "$OS" in
  Linux*) if grep -qi microsoft /proc/version 2>/dev/null; then IS_WSL=true; fi ;;
  MINGW*|MSYS*|CYGWIN*) IS_WSL=false ;;
esac

# npm registry: default to the China mirror (product docs are zh-first, and
# the mirror is a faithful integrity-preserving mirror — the lockfile still
# pins hashes). International or locked-down networks override it.
IDEASEEK_NPM_REGISTRY="${IDEASEEK_NPM_REGISTRY:-https://registry.npmmirror.com}"

# DSW 感知的持久化工具前缀：ModelScope DSW 重启会清空 /usr/local 与
# $HOME，只有工作区卷幸存——node/pnpm 装在这里，重跑本脚本只是快速
# 软链，而不是每个会话重新下载 node + npm i -g pnpm。显式
# IDEASEEK_NODE_PREFIX 优先；没有 /mnt/workspace 的机器返回空、走原
# 路径（/usr/local 或 ~/.local），行为不变。
resolve_persistent_node_prefix() {
  if [ -n "${IDEASEEK_NODE_PREFIX:-}" ]; then
    printf '%s' "$IDEASEEK_NODE_PREFIX"
    return
  fi
  if [ -d /mnt/workspace ] && [ -w /mnt/workspace ]; then
    printf '%s' "/mnt/workspace/.ideaseek-tools/node"
    return
  fi
  printf ''
}
PERSISTENT_NODE_PREFIX="$(resolve_persistent_node_prefix)"
# bootstrap 里 legacy 分支只在为空时兜底；pnpm store 与工具目录重定向只认持久化前缀。
if [ -n "$PERSISTENT_NODE_PREFIX" ]; then
  PERSISTENT_TOOLS_DIR="$(dirname "$PERSISTENT_NODE_PREFIX")"
else
  PERSISTENT_TOOLS_DIR=""
fi
NODE_PREFIX="$PERSISTENT_NODE_PREFIX"

phase "git+node"
step "Checking required tools"

# Git
if command -v git >/dev/null 2>&1; then
  info "git $(git --version | head -1 | awk '{print $3}')"
else
  fail "git not found"
  echo "  Install: https://git-scm.com/downloads"
  exit 1
fi

# 环境预检：磁盘是硬地板（容量准入 <5GiB 暂停实验、装不下 <500MB 直接拦），
# GPU/内存只报告不拦截——CPU-only 机器是合法配置，网络分支在无 curl 时跳过。
preflight_env() {
  local avail_kb mem_kb gpu_line
  avail_kb="$(df -Pk . 2>/dev/null | awk 'NR==2 {print $4}' || true)"
  case "${avail_kb:-}" in '' | *[!0-9]*) avail_kb=0 ;; esac
  if [ "$avail_kb" -lt 512000 ]; then
    fail "disk: ${avail_kb} KB free (<500MB) — free some space and rerun"
    exit 1
  fi
  if [ "$avail_kb" -lt 5242880 ]; then
    warn "disk: $((avail_kb / 1024 / 1024)) GiB free (<5GiB) — experiment admission pauses below 5GiB"
  else
    info "disk: $((avail_kb / 1024 / 1024)) GiB free"
  fi
  if command -v nvidia-smi >/dev/null 2>&1; then
    gpu_line="$(nvidia-smi -L 2>/dev/null | head -1 || true)"
    info "gpu: ${gpu_line:-nvidia-smi present}"
  else
    info "gpu: none detected (CPU-only runs; experiments will be slower)"
  fi
  mem_kb="$(awk '/MemAvailable/ {print $2}' /proc/meminfo 2>/dev/null || echo 0)"
  case "${mem_kb:-}" in '' | *[!0-9]*) mem_kb=0 ;; esac
  if [ "$mem_kb" -gt 0 ]; then
    if [ "$mem_kb" -lt 4194304 ]; then
      warn "mem: $((mem_kb / 1024)) MiB available (<4GiB)"
    else
      info "mem: $((mem_kb / 1024 / 1024)) GiB available"
    fi
  fi
  if command -v curl >/dev/null 2>&1; then
    if curl -fsI --max-time 10 "$IDEASEEK_NPM_REGISTRY" >/dev/null 2>&1; then
      info "net: $IDEASEEK_NPM_REGISTRY reachable"
    else
      warn "net: $IDEASEEK_NPM_REGISTRY unreachable — pnpm bootstrap will try mirrors"
    fi
  fi
}
phase "preflight"
step "Environment preflight"
preflight_env

# Node.js — a bare host must not be a dead end: bootstrap >= 24.9 when
# missing or too old (Linux/macOS; the tarball layout matches nodejs.org).
NODE_REQUIRED_MAJOR=24
NODE_REQUIRED_MINOR=9
node_bin_ok() {
  local bin="$1" ver major rest minor
  ver=$("$bin" --version 2>/dev/null | tr -d 'v') || return 1
  major=${ver%%.*}
  rest=${ver#*.}
  minor=${rest%%.*}
  case "${major}${minor}" in *[!0-9]* | '') return 1 ;; esac
  [ "$major" -gt "$NODE_REQUIRED_MAJOR" ] && return 0
  [ "$major" -eq "$NODE_REQUIRED_MAJOR" ] && [ "$minor" -ge "$NODE_REQUIRED_MINOR" ] && return 0
  return 1
}
node_ok() {
  command -v node >/dev/null 2>&1 || return 1
  node_bin_ok "$(command -v node)"
}

if ! node_ok; then
  case "$OS" in
    Linux | Darwin)
      step "Bootstrapping Node.js >= 24.9"
      NARCH=$(uname -m)
      case "$NARCH" in
        x86_64) NARCH=x64 ;;
        aarch64 | arm64) NARCH=arm64 ;;
        *) NARCH="" ;;
      esac
      case "$OS" in
        Linux) NOS=linux ;;
        Darwin) NOS=darwin ;;
      esac
      if [ -n "$NARCH" ] && command -v curl >/dev/null 2>&1; then
        NODE_V=v24.19.0
        if [ -z "$NODE_PREFIX" ]; then
          NODE_PREFIX=/usr/local/lib/node-ideaseek
          if [ "$(id -u)" -ne 0 ] && [ ! -w /usr/local ]; then
            NODE_PREFIX="$HOME/.local/lib/node-ideaseek"
          fi
        fi
        NODE_LINK=/usr/local/bin
        if [ "$(id -u)" -ne 0 ] && [ ! -w /usr/local ]; then
          NODE_LINK="$HOME/.local/bin"
          mkdir -p "$NODE_LINK"
        fi
        link_node_binaries() {
          ln -sf "$NODE_PREFIX/bin/node" "$NODE_LINK/node"
          ln -sf "$NODE_PREFIX/bin/npm" "$NODE_LINK/npm"
          ln -sf "$NODE_PREFIX/bin/npx" "$NODE_LINK/npx"
          # 先写 bashrc 再入进程 PATH（顺序反了 ensure 会永远跳过）——
          # 否则每个新 shell 都重新 bootstrap 一次（观察项 I5 的根因）。
          ensure_persistent_path "$NODE_LINK"
          export PATH="$NODE_LINK:$PATH"
        }
        if node_bin_ok "$NODE_PREFIX/bin/node"; then
          # 持久化前缀里已有合格 node（DSW 重启只清 /usr/local，不清工作区）
          # ——重新软链即可，跳过整个下载。
          link_node_binaries
          info "node $(node --version) → $NODE_PREFIX (persisted, relinked)"
        else
          NODE_TAR="/tmp/node-${NODE_V}-${NOS}-${NARCH}.tar.xz"
          if curl -fsSL --max-time 300 \
            "https://registry.npmmirror.com/-/binary/node/${NODE_V}/node-${NODE_V}-${NOS}-${NARCH}.tar.xz" \
            -o "$NODE_TAR" 2>/dev/null ||
            curl -fsSL --max-time 300 \
              "https://nodejs.org/dist/${NODE_V}/node-${NODE_V}-${NOS}-${NARCH}.tar.xz" \
              -o "$NODE_TAR" 2>/dev/null; then
            mkdir -p "$NODE_PREFIX"
            tar -xJf "$NODE_TAR" -C "$NODE_PREFIX" --strip-components=1
            rm -f "$NODE_TAR"
            link_node_binaries
            info "node $(node --version) → $NODE_LINK/node"
          else
            fail "node download failed (npmmirror + nodejs.org both unreachable)"
            exit 1
          fi
        fi
      else
        fail "node >= 24.9 required and cannot auto-install on this platform"
        echo "  Install: https://nodejs.org/ (LTS recommended)"
        exit 1
      fi
      ;;
    *)
      fail "node not found"
      echo "  Install: https://nodejs.org/ (LTS recommended)"
      exit 1
      ;;
  esac
fi

if node_ok; then
  info "node $(node --version)"
else
  fail "node $(node --version 2>/dev/null || echo missing) < 24.9 required — upgrade: https://nodejs.org/"
  exit 1
fi

# npm 的全局 bin 目录必须在 PATH 上：自举 node 后 `npm i -g` 的产物
# （服务器上的 pnpm 就是这么丢的——装上了，PATH 里没有，到 pnpm install 才炸）
NPM_GLOBAL_BIN="$(npm prefix -g 2>/dev/null)/bin"
if [ -n "$NPM_GLOBAL_BIN" ] && [ -d "$NPM_GLOBAL_BIN" ]; then
  case ":$PATH:" in
    *":$NPM_GLOBAL_BIN:"*) ;;
    *) export PATH="$NPM_GLOBAL_BIN:$PATH" ;;
  esac
fi

# pnpm
phase "pnpm"
pnpm_ok() {
  command -v pnpm >/dev/null 2>&1 || return 1
  # 有界探测：半坏的 pnpm（装到一半被实例重启打断）会在 --version 上
  # 挂死——把它当缺失处理走重装，而不是让整个 setup 卡住。
  if command -v timeout >/dev/null 2>&1; then
    timeout 15 pnpm --version >/dev/null 2>&1
  else
    pnpm --version >/dev/null 2>&1
  fi
}
if pnpm_ok; then
  info "pnpm $(pnpm --version)"
else
  warn "pnpm not found or broken — installing..."
  # 每一步都先验健康再决定是否继续：半残的已装包会让 npm no-op"成功"，
  # 链式 || 会短路掉后面的救济路径（实测踩过）。
  # --fetch-* 限单次请求空闲，timeout 限总墙钟——DSW 网络抖动时 npm 默认
  # 能等十几分钟像死机。
  npm_install_pnpm() {
    local allow="$1" registry="$2"
    local args=(install -g --force pnpm --registry="$registry" --fetch-timeout=60000 --fetch-retries=2)
    if [ -n "$allow" ]; then
      args=(install -g --force "$allow" pnpm --registry="$registry" --fetch-timeout=60000 --fetch-retries=2)
    fi
    if command -v timeout >/dev/null 2>&1; then
      timeout 300 npm "${args[@]}"
    else
      npm "${args[@]}"
    fi
  }
  # C1（实测两轮踩过）：装到一半被实例重启打断的 pnpm 留下 ENOTEMPTY 残留，
  # npm --force 永远删不干净——之后每次重装都在 --version 上段错误循环。
  # 安装前先手动清掉 global 残留与 bin 链接。
  clean_broken_pnpm() {
    local root prefix
    root="$(npm root -g 2>/dev/null || true)"
    if [ -n "$root" ] && [ -d "$root/pnpm" ]; then
      warn "removing broken pnpm at $root/pnpm"
      rm -rf "$root/pnpm" || true
    fi
    prefix="$(npm prefix -g 2>/dev/null || true)"
    if [ -n "$prefix" ]; then
      rm -f "$prefix/bin/pnpm" "$prefix/bin/pnpx" 2>/dev/null || true
    fi
    hash -r 2>/dev/null || true
  }
  # 回退链：多镜像 → 官方源 → 独立安装器（完全绕开 npm registry）。
  # allow-scripts 每级必带：新 npm 默认拦 pnpm 的 postinstall，漏掉就装成
  # "文件在但跑不起来"的半残（实测：EIDLETIMEOUT 后的无 flag 重试踩过）。
  # C2（实测）：npmmirror 单源在 DSW 上会 EIDLETIMEOUT——腾讯/华为两个同国
  # 镜像实测可达，逐层试到通为止，不让单源抖动打穿整个引导。
  clean_broken_pnpm
  for pnpm_registry in \
    "$IDEASEEK_NPM_REGISTRY" \
    "https://mirrors.cloud.tencent.com/npm" \
    "https://mirrors.huaweicloud.com/repository/npm" \
    "https://registry.npmjs.org"
  do
    # if 条件上下文才安全：`pnpm_ok && break` 在 set -e 下 pnpm_ok 失败会直接退出
    if pnpm_ok; then break; fi
    npm_install_pnpm "--allow-scripts=pnpm" "$pnpm_registry" || true
  done
  # allow-scripts 标志本身出问题时的无 flag 重试（保持原有救济层）
  pnpm_ok || npm_install_pnpm "" "https://registry.npmjs.org" || true
  # 第三级只在持久前缀机器上跑，pnpm 落 tools-bin——通用 PATH 钩子每会话
  # 挂载，重启不丢。
  if ! pnpm_ok && [ -n "$PERSISTENT_TOOLS_DIR" ] && command -v curl >/dev/null 2>&1; then
    warn "npm registries unreachable — standalone installer → $PERSISTENT_TOOLS_DIR/bin"
    PnpmInstallScript="/tmp/ideaseek-pnpm-install.sh"
    if curl -fsSL --max-time 60 https://get.pnpm.io/install.sh -o "$PnpmInstallScript"; then
      # timeout 默认按进程组发信号：install.sh 自己内部的下载也必须有界
      # —— --max-time 只覆盖取脚本这一步，实测卡死发生在脚本内部下载。
      if command -v timeout >/dev/null 2>&1; then
        timeout -k10 240 env PNPM_HOME="$PERSISTENT_TOOLS_DIR/bin" SHELL=bash \
          bash "$PnpmInstallScript" || true
      else
        env PNPM_HOME="$PERSISTENT_TOOLS_DIR/bin" SHELL=bash bash "$PnpmInstallScript" || true
      fi
      rm -f "$PnpmInstallScript"
    fi
    export PATH="$PERSISTENT_TOOLS_DIR/bin:$PATH"
  fi
  hash -r
  if pnpm_ok; then
    info "pnpm $(pnpm --version)"
  else
    fail "pnpm bootstrap failed (registry: $IDEASEEK_NPM_REGISTRY)"
    echo "  Manual: curl -fsSL https://get.pnpm.io/install.sh | env PNPM_HOME=\"\$HOME/.local/bin\" SHELL=bash bash -"
    echo "  Then rerun: bash setup.sh"
    exit 1
  fi
fi

# Python
phase "python-worker"
if command -v python >/dev/null 2>&1; then
  PY_VER=$(python --version 2>&1 | awk '{print $2}')
  info "python $PY_VER"
elif command -v python3 >/dev/null 2>&1; then
  PY_VER=$(python3 --version 2>&1 | awk '{print $2}')
  info "python3 $PY_VER"
else
  warn "python not found — needed for experiments"
  case "$OS" in
    Darwin*) echo "  Install: brew install python3" ;;
    Linux*)  echo "  Install: sudo apt install python3 python3-pip" ;;
    *)       echo "  Install: https://python.org/downloads/ (check 'Add to PATH')" ;;
  esac
fi

# Python worker 依赖（pypdf/pdfplumber 等）：不装则第一次 `ideaseek ingest`
# 就以 PARSER_MISSING 全量失败——装完 node 栈却用不了核心链路。
# CLI 优先使用 worker/python/.venv（见 worker/python/README.md）。
worker_deps_ok() {
  local venv="$1"
  [ -x "$venv/bin/python" ] && "$venv/bin/python" -c 'import pypdf, pdfplumber' 2>/dev/null
}
# venv 存在但其 python 跑不起来 = 上一个 pod 留下的死链（符号链接指向已
# 蒸发的旧 python）。`python3 -m venv` 对这种半坏 venv 不修复——ensurepip
# 起不来，venv 模块以 `Error: [Errno 2] ... .venv/bin/python3` 整体退出。
# venv 是纯生成物，坏了就整目录重建。
worker_venv_broken() {
  local venv="$1"
  [ -e "$venv" ] || return 1
  ! "$venv/bin/python" -c 'import sys' >/dev/null 2>&1
}
if command -v python3 >/dev/null 2>&1 || command -v python >/dev/null 2>&1; then
  WORKER_VENV="$(pwd)/worker/python/.venv"
  if worker_deps_ok "$WORKER_VENV"; then
    info "python worker venv ready (worker/python/.venv)"
  else
    step "Installing Python worker dependencies"
    PYBIN="$(command -v python3 || command -v python)"
    if worker_venv_broken "$WORKER_VENV"; then
      warn "stale worker venv from a previous pod (broken python links) — recreating"
      rm -rf "$WORKER_VENV"
    fi
    if "$PYBIN" -m venv "$WORKER_VENV" &&
      "$WORKER_VENV/bin/pip" install --quiet -r worker/python/requirements.txt &&
      worker_deps_ok "$WORKER_VENV"; then
      info "worker deps: pypdf + pdfplumber importable"
    else
      fail "python worker dependency install failed"
      echo "  Manual: cd worker/python && python3 -m venv .venv && .venv/bin/pip install -r requirements.txt"
      exit 1
    fi
  fi
fi

# LaTeX (pdflatex)
if command -v pdflatex >/dev/null 2>&1; then
  info "pdflatex available"
else
  warn "pdflatex not found — needed for 'ideaseek paper compile'"
  case "$OS" in
    Darwin*) echo "  Install: brew install --cask mactex-no-gui" ;;
    Linux*)  echo "  Install: sudo apt install texlive-full (or texlive-latex-recommended)" ;;
    *)       echo "  Install: https://tug.org/texlive/ (Windows installer)" ;;
  esac
fi

# SVG→PDF converter (Inkscape or rsvg-convert)
if command -v inkscape >/dev/null 2>&1; then
  info "inkscape available"
elif command -v rsvg-convert >/dev/null 2>&1; then
  info "rsvg-convert available"
else
  warn "no SVG→PDF converter — 'paper diagram' figures will be skipped"
  case "$OS" in
    Darwin*) echo "  Install: brew install --cask inkscape" ;;
    Linux*)  echo "  Install: sudo apt install librsvg2-bin  (or inkscape)" ;;
    *)       echo "  Install: https://inkscape.org/ (Windows installer)" ;;
  esac
fi

phase "pnpm-install"
step "Installing IdeaSeek dependencies"
info "npm registry: $IDEASEEK_NPM_REGISTRY (override: IDEASEEK_NPM_REGISTRY=...)"
if [ -n "$PERSISTENT_NODE_PREFIX" ]; then
  # 持久化前缀 → 下载缓存放同级目录：DSW 重启后 pnpm install 秒级完成，
  # 全新克隆/修复依赖也不用重拉几百 MB（workspace 卷是唯一持久的位置）。
  PNPM_STORE="$(dirname "$PERSISTENT_NODE_PREFIX")/pnpm-store"
  info "pnpm store: $PNPM_STORE (persistent)"
  pnpm install --registry="$IDEASEEK_NPM_REGISTRY" --store-dir "$PNPM_STORE"
else
  pnpm install --registry="$IDEASEEK_NPM_REGISTRY"
fi

phase "build"
step "Building IdeaSeek"
pnpm build

phase "link"
step "Making ideaseek globally available"
# npm link creates a global symlink to the local dist/cli.js
npm link 2>/dev/null || {
  # Fallback: add to PATH manually
  IDEASeek_BIN="$(pwd)/dist/cli.js"
  SHELL_RC=""
  case "$SHELL" in
    */zsh)  SHELL_RC="$HOME/.zshrc" ;;
    */bash) SHELL_RC="$HOME/.bashrc" ;;
    *)      SHELL_RC="$HOME/.profile" ;;
  esac
  if ! grep -q "ideaseek" "$SHELL_RC" 2>/dev/null; then
    echo "alias ideaseek='node $IDEASeek_BIN'" >> "$SHELL_RC"
    info "alias added to $SHELL_RC — restart your terminal"
  fi
}

# 持久化全局命令（npm 的 prefix bin 只在本进程被加进 PATH，
# 用户下个 shell 要靠系统 PATH 目录里的软链找到 ideaseek/pnpm）
persist_link ideaseek || true
persist_link pnpm || true

# 通用持久化工具目录：工作区卷上自建的 bin/（用户迁移进来的任何可执行
# 文件）挂上 PATH——setup.sh 只认目录、不认具体工具名，第三方 CLI 的
# 迁移命令见 docs/QUALITY_ACCEPTANCE.md。目录不存在则完全静默。
if [ -n "$PERSISTENT_TOOLS_DIR" ] && [ -d "$PERSISTENT_TOOLS_DIR/bin" ]; then
  ensure_persistent_path "$PERSISTENT_TOOLS_DIR/bin"
  case ":$PATH:" in
    *":$PERSISTENT_TOOLS_DIR/bin:"*) ;;
    *) export PATH="$PERSISTENT_TOOLS_DIR/bin:$PATH" ;;
  esac
  info "tools bin on PATH: $PERSISTENT_TOOLS_DIR/bin"
fi

# Verify
if command -v ideaseek >/dev/null 2>&1; then
  info "ideaseek is globally available"
else
  warn "ideaseek not on PATH yet — restart your terminal or run: npm link"
fi

phase ""
info "total setup time: ${SECONDS}s"

step "Setup complete!"
echo ""
echo "Next steps:"
echo "  1. cd your-project-directory"
echo "  2. ideaseek init"
echo "  3. ideaseek setup          # verify environment"
echo "  4. ideaseek models setup   # configure API key"
echo "  5. ideaseek prepare --question \"your research question\""
