#!/usr/bin/env bash
#
# Per-user installer for Arbiter on Linux. No root required.
#
#   ./scripts/install.sh [--startup] [--no-start] [--prefix DIR] [--bin-dir DIR]
#                        [--no-deps] [--dry-run] [--allow-root]
#
# What it does:
#   * copies the app to  ~/.local/share/arbiter           (--prefix)
#   * installs production dependencies there (npm ci --omit=dev)
#   * builds the browser extension into <prefix>/dist     (Firefox .xpi + Chromium zip)
#   * puts an `arbiter` launcher in ~/.local/bin           (--bin-dir)
#   * with --startup, runs Arbiter at login via a systemd user unit, or an XDG
#     autostart entry on machines without systemd
#
# Your data (token, config, audit log) stays in ~/.arbiter and is never touched.
# Remove everything with ./scripts/uninstall.sh.

set -euo pipefail

SRC_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
PREFIX="${XDG_DATA_HOME:-$HOME/.local/share}/arbiter"
BIN_DIR="$HOME/.local/bin"
CONFIG_HOME="${XDG_CONFIG_HOME:-$HOME/.config}"
STARTUP=0
START_NOW=1
INSTALL_DEPS=1
DRY_RUN=0
ALLOW_ROOT=0
MIN_NODE_MAJOR=20
MIN_NODE_MINOR=11

if [ -t 1 ]; then
  BOLD=$'\033[1m'; GREEN=$'\033[32m'; YELLOW=$'\033[33m'; RED=$'\033[31m'; DIM=$'\033[2m'; RESET=$'\033[0m'
else
  BOLD=""; GREEN=""; YELLOW=""; RED=""; DIM=""; RESET=""
fi

say()  { printf '%s\n' "$*"; }
step() { printf '%s==>%s %s\n' "$GREEN" "$RESET" "$*"; }
warn() { printf '%swarning:%s %s\n' "$YELLOW" "$RESET" "$*" >&2; }
die()  { printf '%serror:%s %s\n' "$RED" "$RESET" "$*" >&2; exit 1; }
run()  { if [ "$DRY_RUN" = 1 ]; then printf '%s[dry-run]%s %s\n' "$DIM" "$RESET" "$*"; else "$@"; fi; }

usage() {
  sed -n '3,20p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'
}

while [ $# -gt 0 ]; do
  case "$1" in
    --startup)    STARTUP=1 ;;
    --no-start)   START_NOW=0 ;;
    --no-deps)    INSTALL_DEPS=0 ;;
    --dry-run)    DRY_RUN=1 ;;
    --allow-root) ALLOW_ROOT=1 ;;
    --prefix)     [ $# -ge 2 ] || die "--prefix needs a directory"; PREFIX="$2"; shift ;;
    --prefix=*)   PREFIX="${1#*=}" ;;
    --bin-dir)    [ $# -ge 2 ] || die "--bin-dir needs a directory"; BIN_DIR="$2"; shift ;;
    --bin-dir=*)  BIN_DIR="${1#*=}" ;;
    -h|--help)    usage; exit 0 ;;
    *)            die "unknown option: $1 (try --help)" ;;
  esac
  shift
done

# ---------------------------------------------------------------- checks

[ "$(uname -s)" = "Linux" ] || die "this installer is for Linux; on Windows use scripts\\install.ps1"

if [ "$(id -u)" = "0" ] && [ "$ALLOW_ROOT" != 1 ]; then
  die "refusing to install as root: Arbiter runs commands as the user who starts it. Run as your normal user (or pass --allow-root if you really mean it)."
fi

command -v node >/dev/null 2>&1 || die "Node.js ${MIN_NODE_MAJOR}.${MIN_NODE_MINOR}+ is required but 'node' was not found. Install it from https://nodejs.org or your package manager."
NODE_BIN="$(command -v node)"
NODE_VERSION="$("$NODE_BIN" -p 'process.versions.node')"
NODE_MAJOR="${NODE_VERSION%%.*}"
NODE_REST="${NODE_VERSION#*.}"
NODE_MINOR="${NODE_REST%%.*}"
if [ "$NODE_MAJOR" -lt "$MIN_NODE_MAJOR" ] || { [ "$NODE_MAJOR" -eq "$MIN_NODE_MAJOR" ] && [ "$NODE_MINOR" -lt "$MIN_NODE_MINOR" ]; }; then
  die "Node.js ${MIN_NODE_MAJOR}.${MIN_NODE_MINOR}+ is required (found ${NODE_VERSION})."
fi
if [ "$INSTALL_DEPS" = 1 ]; then
  command -v npm >/dev/null 2>&1 || die "npm was not found; it is needed to install dependencies (or pass --no-deps if node_modules is already in place)."
fi

[ -f "$SRC_ROOT/src/index.js" ] || die "run this script from an Arbiter checkout (src/index.js not found under $SRC_ROOT)"

case "$PREFIX" in
  ""|"/"|"$HOME"|"$HOME/") die "refusing to install into '$PREFIX'" ;;
esac
if [ "$PREFIX" = "$SRC_ROOT" ]; then
  die "the install prefix is the checkout itself; choose another --prefix"
fi

LAUNCHER="$BIN_DIR/arbiter"
UNIT_DIR="$CONFIG_HOME/systemd/user"
UNIT_FILE="$UNIT_DIR/arbiter.service"
AUTOSTART_DIR="$CONFIG_HOME/autostart"
AUTOSTART_FILE="$AUTOSTART_DIR/arbiter.desktop"

step "Installing Arbiter (Node ${NODE_VERSION})"
say "    source:   $SRC_ROOT"
say "    app dir:  $PREFIX"
say "    launcher: $LAUNCHER"
say "    data:     ${ARBITER_HOME:-$HOME/.arbiter} (kept as is)"
[ "$DRY_RUN" = 1 ] && say "    ${DIM}dry run: nothing will be changed${RESET}"

# ---------------------------------------------------------------- extension build

if [ ! -f "$SRC_ROOT/dist/arbiter-extension.xpi" ]; then
  step "Building the browser extension"
  if ! run "$NODE_BIN" "$SRC_ROOT/scripts/build-extension.js" --out "$SRC_ROOT/dist"; then
    warn "could not build the extension; install it later with: npm run build:extension"
  fi
fi

# ---------------------------------------------------------------- copy the app

step "Copying the app"
STAGE="${PREFIX}.new.$$"
run rm -rf "$STAGE"
run mkdir -p "$STAGE"
for item in src public scripts package.json package-lock.json LICENSE README.md CHANGELOG.md docs dist; do
  if [ -e "$SRC_ROOT/$item" ]; then
    run cp -a "$SRC_ROOT/$item" "$STAGE/$item"
  fi
done
# Windows-only helpers have no use in a Linux install.
run rm -f "$STAGE"/scripts/*.ps1 "$STAGE"/scripts/*.vbs 2>/dev/null || true

if [ "$INSTALL_DEPS" = 1 ]; then
  step "Installing dependencies"
  if [ "$DRY_RUN" = 1 ]; then
    say "${DIM}[dry-run]${RESET} (cd $STAGE && npm ci --omit=dev)"
  else
    ( cd "$STAGE" && { npm ci --omit=dev --no-audit --no-fund || npm install --omit=dev --no-audit --no-fund; } ) \
      || { rm -rf "$STAGE"; die "npm could not install dependencies"; }
  fi
fi

# Stop a running copy before swapping files under it.
if [ "$DRY_RUN" != 1 ] && command -v systemctl >/dev/null 2>&1; then
  systemctl --user stop arbiter.service >/dev/null 2>&1 || true
fi

if [ "$DRY_RUN" = 1 ]; then
  say "${DIM}[dry-run]${RESET} replace $PREFIX with the staged copy"
else
  rm -rf "${PREFIX}.old"
  [ -e "$PREFIX" ] && mv "$PREFIX" "${PREFIX}.old"
  mv "$STAGE" "$PREFIX"
  rm -rf "${PREFIX}.old"
fi

# ---------------------------------------------------------------- launcher

step "Creating the launcher"
run mkdir -p "$BIN_DIR"
if [ "$DRY_RUN" = 1 ]; then
  say "${DIM}[dry-run]${RESET} write $LAUNCHER"
else
  cat > "$LAUNCHER" <<EOF
#!/bin/sh
# Generated by Arbiter's installer.
#   arbiter            start the service        arbiter doctor      check the setup
#   arbiter update     install the latest       arbiter uninstall   remove Arbiter
case "\${1:-}" in
  uninstall)
    shift
    exec bash "$PREFIX/scripts/uninstall.sh" --prefix "$PREFIX" --bin-dir "$BIN_DIR" "\$@" ;;
  update)
    shift
    command -v curl >/dev/null 2>&1 || { echo "arbiter update needs curl" >&2; exit 1; }
    curl -fsSL "https://raw.githubusercontent.com/\${ARBITER_REPO:-Mossesmuwa/arbiter}/\${ARBITER_REF:-main}/install.sh" | bash -s -- --prefix "$PREFIX" --bin-dir "$BIN_DIR" "\$@"
    exit \$? ;;
esac
NODE="\${ARBITER_NODE:-$NODE_BIN}"
[ -x "\$NODE" ] || NODE=node
exec "\$NODE" "$PREFIX/src/index.js" "\$@"
EOF
  chmod 755 "$LAUNCHER"
fi

# ---------------------------------------------------------------- run at login

# Same unit the control panel's "run at login" switch writes, so both agree.
systemd_quote() {
  local v="$1"
  v="${v//%/%%}"; v="${v//\$/\$\$}"; v="${v//\\/\\\\}"; v="${v//\"/\\\"}"
  printf '"%s"' "$v"
}

write_autostart() {
  mkdir -p "$AUTOSTART_DIR"
  {
    printf '[Desktop Entry]\nType=Application\nName=Arbiter\n'
    printf 'Comment=Arbiter local execution bridge\n'
    printf 'Exec="%s" "%s" --background\n' "$NODE_BIN" "$PREFIX/src/index.js"
    printf 'X-GNOME-Autostart-enabled=true\nTerminal=false\n'
  } > "$AUTOSTART_FILE"
  chmod 600 "$AUTOSTART_FILE"
}

# Write and enable the user unit. Returns non-zero (and leaves nothing behind)
# if systemd refuses, so the caller can fall back to XDG autostart instead of
# aborting a perfectly good install.
enable_systemd_unit() {
  mkdir -p "$UNIT_DIR"
  {
    printf '[Unit]\nDescription=Arbiter local execution bridge\nAfter=network-online.target\n\n'
    printf '[Service]\nType=simple\n'
    printf 'ExecStart=%s %s --background\n' "$(systemd_quote "$NODE_BIN")" "$(systemd_quote "$PREFIX/src/index.js")"
    printf 'WorkingDirectory=%s\nRestart=on-failure\nRestartSec=3\n\n' "$(systemd_quote "$PREFIX")"
    printf '[Install]\nWantedBy=default.target\n'
  } > "$UNIT_FILE"
  chmod 600 "$UNIT_FILE"
  if systemctl --user daemon-reload \
    && { if [ "$START_NOW" = 1 ]; then systemctl --user enable --now arbiter.service; else systemctl --user enable arbiter.service; fi; }; then
    [ "$START_NOW" = 1 ] && STARTED=1
    return 0
  fi
  rm -f "$UNIT_FILE"
  return 1
}

STARTED=0
if [ "$STARTUP" = 1 ]; then
  USE_SYSTEMD=0
  # ARBITER_NO_SYSTEMD=1 forces XDG autostart (used by the tests, handy on odd setups).
  if [ "${ARBITER_NO_SYSTEMD:-0}" != 1 ] && command -v systemctl >/dev/null 2>&1 && [ -d /run/systemd/system ] && systemctl --user show-environment >/dev/null 2>&1; then
    USE_SYSTEMD=1
  fi
  if [ "$USE_SYSTEMD" = 1 ] && [ "$DRY_RUN" = 1 ]; then
    step "Enabling run-at-login (systemd user unit)"
    say "${DIM}[dry-run]${RESET} write $UNIT_FILE and enable it"
  elif [ "$USE_SYSTEMD" = 1 ]; then
    step "Enabling run-at-login (systemd user unit)"
    if ! enable_systemd_unit; then
      warn "systemd would not enable the unit; falling back to XDG autostart"
      write_autostart
    fi
  else
    step "Enabling run-at-login (XDG autostart; systemd user session not available)"
    if [ "$DRY_RUN" = 1 ]; then
      say "${DIM}[dry-run]${RESET} write $AUTOSTART_FILE"
    else
      write_autostart
    fi
  fi
fi

# ---------------------------------------------------------------- start now

if [ "$START_NOW" = 1 ] && [ "$STARTED" = 0 ]; then
  step "Starting Arbiter in the background"
  if [ "$DRY_RUN" = 1 ]; then
    say "${DIM}[dry-run]${RESET} node $PREFIX/scripts/start-background.js"
  elif ! "$NODE_BIN" "$PREFIX/scripts/start-background.js"; then
    warn "Arbiter did not report healthy in time; start it with: arbiter"
  fi
fi

# ---------------------------------------------------------------- summary

say ""
step "Done"
say ""
say "    ${BOLD}1.${RESET} Open the control panel:  http://127.0.0.1:17373/   (add your project folder under Settings > Allowed roots)"
say "    ${BOLD}2.${RESET} Install the browser extension:"
say "         Firefox   ${PREFIX}/dist/arbiter-extension.xpi"
say "                   about:addons > gear > Install Add-on From File"
say "         Chromium  ${PREFIX}/dist/chromium"
say "                   chrome://extensions > Developer mode > Load unpacked"
say "    ${BOLD}3.${RESET} Click Pair in the control panel (or paste the token from: arbiter --print-token)"
say ""
say "    Check everything any time with: ${BOLD}arbiter doctor${RESET}"
case ":$PATH:" in
  *":$BIN_DIR:"*) ;;
  *) warn "$BIN_DIR is not on your PATH; add it to run 'arbiter' directly: export PATH=\"$BIN_DIR:\$PATH\"" ;;
esac
say "    Update:  arbiter update       Remove:  arbiter uninstall"
