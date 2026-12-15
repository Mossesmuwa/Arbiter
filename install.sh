#!/usr/bin/env bash
#
# Arbiter one-line installer for Linux (no root needed).
#
#   curl -fsSL https://raw.githubusercontent.com/Mossesmuwa/arbiter/main/install.sh | bash
#   curl -fsSL https://raw.githubusercontent.com/Mossesmuwa/arbiter/main/install.sh | bash -s -- --startup
#
# It downloads Arbiter into a temporary folder, runs scripts/install.sh from it
# (all of its options work here: --startup, --no-start, --prefix, --dry-run, ...)
# and removes the download again. Your data in ~/.arbiter is never touched.
#
# Environment:
#   ARBITER_REPO   GitHub repository to install from   (default: Mossesmuwa/arbiter)
#   ARBITER_REF    branch, tag or commit to install      (default: main)
#   ARBITER_URL    full git URL to clone instead of GitHub (for mirrors and testing)

set -euo pipefail

REPO="${ARBITER_REPO:-Mossesmuwa/arbiter}"
REF="${ARBITER_REF:-main}"
CLONE_URL="${ARBITER_URL:-https://github.com/${REPO}.git}"

if [ -t 1 ]; then
  BOLD=$'\033[1m'; GREEN=$'\033[32m'; YELLOW=$'\033[33m'; RED=$'\033[31m'; RESET=$'\033[0m'
else
  BOLD=""; GREEN=""; YELLOW=""; RED=""; RESET=""
fi
step() { printf '%s==>%s %s\n' "$GREEN" "$RESET" "$*"; }
warn() { printf '%swarning:%s %s\n' "$YELLOW" "$RESET" "$*" >&2; }
die()  { printf '%serror:%s %s\n' "$RED" "$RESET" "$*" >&2; exit 1; }

[ "$(uname -s)" = "Linux" ] || die "this installer is for Linux. On Windows use the ArbiterSetup installer; see the README."

node_help() {
  cat >&2 <<'EOF'

Node.js 20.11 or newer is required. Install it with one of:

  Debian / Ubuntu   sudo apt install nodejs npm        (or use NodeSource / nvm for a newer one)
  Fedora            sudo dnf install nodejs npm
  Arch / Manjaro    sudo pacman -S nodejs npm
  openSUSE          sudo zypper install nodejs20 npm20
  Any distro        https://github.com/nvm-sh/nvm  then:  nvm install --lts

Then run this installer again.
EOF
}

if ! command -v node >/dev/null 2>&1; then
  warn "Node.js was not found."
  node_help
  exit 1
fi
NODE_MAJOR="$(node -p 'process.versions.node.split(".")[0]')"
if [ "$NODE_MAJOR" -lt 20 ]; then
  warn "Node.js $(node -p 'process.versions.node') is too old."
  node_help
  exit 1
fi
command -v npm >/dev/null 2>&1 || die "npm was not found. Install it together with Node.js (see above)."

WORK="$(mktemp -d "${TMPDIR:-/tmp}/arbiter-install.XXXXXX")"
cleanup() { rm -rf "$WORK"; }
trap cleanup EXIT

step "Downloading Arbiter (${REPO} @ ${REF})"
if command -v git >/dev/null 2>&1; then
  if ! git clone --quiet --depth 1 --branch "$REF" "$CLONE_URL" "$WORK/src" 2>/dev/null; then
    # --branch only takes branches and tags; fall back to a full fetch for a commit id.
    git clone --quiet "$CLONE_URL" "$WORK/src" \
      || die "could not download ${CLONE_URL}"
    git -C "$WORK/src" checkout --quiet "$REF" || die "could not find '${REF}' in ${REPO}"
  fi
elif command -v curl >/dev/null 2>&1 && command -v tar >/dev/null 2>&1; then
  mkdir -p "$WORK/src"
  curl -fsSL "https://codeload.github.com/${REPO}/tar.gz/${REF}" | tar -xz -C "$WORK/src" --strip-components=1 \
    || die "could not download ${REPO} @ ${REF}"
else
  die "need either git, or curl and tar, to download Arbiter."
fi

[ -f "$WORK/src/scripts/install.sh" ] || die "scripts/install.sh is missing from ${REPO} @ ${REF}; try ARBITER_REF=<a newer branch or tag>."

step "Running the installer"
bash "$WORK/src/scripts/install.sh" "$@"

printf '\n%sNext:%s run %sarbiter doctor%s to check everything, then follow the two extension steps above.\n' "$BOLD" "$RESET" "$BOLD" "$RESET"
