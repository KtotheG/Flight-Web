#!/usr/bin/env bash
# toolbox/install-graphify-msi.sh — user-local installer for the free, open-source local
# Graphify CLI (PyPI package "graphifyy", Graphify-Labs/graphify, Apache-2.0).
#
# - Installs ONLY into ~/flight-toolbox/graphify-venv (override with GRAPHIFY_VENV=...).
# - Zero sudo, no system packages, no global pip, no cloud account, no API keys.
# - Does NOT install Neo4j or FalkorDB (local graph.json is enough for our repos).
# - Does NOT run "graphify install" (that copies agent skill files into platform configs).
# - Clean removal for the MSI return to Fusion 360: rm -rf ~/flight-toolbox
#
# Required by: playbooks/msi-runner-ops.md (Graphify toolbox install)
#
# Usage:
#   bash toolbox/install-graphify-msi.sh              # install or upgrade in place
#   bash toolbox/install-graphify-msi.sh --check      # verify existing install only
set -euo pipefail

VENV="${GRAPHIFY_VENV:-$HOME/flight-toolbox/graphify-venv}"
PKG="${GRAPHIFYY_SPEC:-graphifyy}"

check() {
  [ -x "$VENV/bin/graphify" ] || { echo "graphify not installed at $VENV"; return 1; }
  echo "graphify: $VENV/bin/graphify"
  "$VENV/bin/graphify" --version
  if command -v uv >/dev/null 2>&1; then uv pip show --python "$VENV/bin/python" graphifyy | grep -E '^(Name|Version|License)';
  else "$VENV/bin/python" -m pip show graphifyy | grep -E '^(Name|Version|License)'; fi
}

if [ "${1:-}" = "--check" ]; then check; exit $?; fi
if [ "$(id -u)" = 0 ]; then echo "Refusing to install as root: Graphify must stay user-local (zero sudo)." >&2; exit 1; fi

mkdir -p "$(dirname "$VENV")"
if command -v uv >/dev/null 2>&1; then
  [ -x "$VENV/bin/python" ] || uv venv "$VENV"
  uv pip install --python "$VENV/bin/python" --upgrade "$PKG"
else
  command -v python3 >/dev/null 2>&1 || { echo "python3 is required" >&2; exit 1; }
  [ -x "$VENV/bin/python" ] || python3 -m venv "$VENV"
  "$VENV/bin/python" -m pip install -q --disable-pip-version-check --upgrade "$PKG"
fi
check
echo "OK: local Graphify ready. Index a repo with: bash toolbox/run-graphify.sh build <repo-dir>"
echo "Uninstall later (Fusion 360 return): rm -rf \"$(dirname "$VENV")\""
