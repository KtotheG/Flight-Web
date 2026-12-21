#!/usr/bin/env bash
# toolbox/run-graphify.sh — build/update and query the LOCAL Graphify knowledge graph for a repo.
#
# 100% local: tree-sitter AST extraction only (--code-only) and clustering without LLM
# community naming (--no-label). Every cloud/LLM API key is unset before graphify runs,
# so no cloud LLM API is ever called. graphify-out/ is kept out of git via .gitignore
# (and via .git/info/exclude as a fallback).
#
# Required by:
#   playbooks/flight-web-release-audit.md  (Flight-Web STEP 1 + DONE MEANS marker 1)
#   playbooks/flight-runner-ci-guard.md    (Flight-Runner STEP 1 + DONE MEANS marker 1)
#
# Usage:
#   toolbox/run-graphify.sh build   [REPO_DIR]              # full local (re)index: graph.json, GRAPH_REPORT.md, graph.html
#   toolbox/run-graphify.sh update  [REPO_DIR]              # incremental re-extract after code changes (no LLM)
#   toolbox/run-graphify.sh god     [REPO_DIR] [--top N]    # most connected nodes (architectural hubs)
#   toolbox/run-graphify.sh impact  SYMBOL [REPO_DIR]       # reverse traversal: what is affected if SYMBOL changes
#   toolbox/run-graphify.sh callers SYMBOL [REPO_DIR]       # call sites into SYMBOL
#   toolbox/run-graphify.sh callees SYMBOL [REPO_DIR]       # call sites out of SYMBOL
#   toolbox/run-graphify.sh explain SYMBOL [REPO_DIR]       # node + neighbors
#   toolbox/run-graphify.sh query   "question" [REPO_DIR]   # BFS traversal of graph.json
#   toolbox/run-graphify.sh tests   SYMBOL [REPO_DIR]       # test files that exercise SYMBOL
#   toolbox/run-graphify.sh outline FILE [REPO_DIR]         # file symbols with line numbers
#   toolbox/run-graphify.sh cycles  [REPO_DIR]              # circular imports
#   toolbox/run-graphify.sh metrics [REPO_DIR]              # node/edge/community counts + top 5 God nodes + freshness
#
# Graphify venv lookup order: $GRAPHIFY_VENV, /workspace/flight-toolbox/graphify-venv (bot box),
# ~/flight-toolbox/graphify-venv (MSI WSL2, installed by toolbox/install-graphify-msi.sh).
set -euo pipefail

usage() { sed -n '2,30p' "$0" | sed 's/^# \{0,1\}//'; }

find_graphify() {
  local v
  for v in "${GRAPHIFY_VENV:-}" /workspace/flight-toolbox/graphify-venv "$HOME/flight-toolbox/graphify-venv"; do
    if [ -n "$v" ] && [ -x "$v/bin/graphify" ]; then echo "$v/bin/graphify"; return 0; fi
  done
  if command -v graphify >/dev/null 2>&1; then command -v graphify; return 0; fi
  echo "run-graphify: graphify CLI not found (install with toolbox/install-graphify-msi.sh or uv venv /workspace/flight-toolbox/graphify-venv)" >&2
  return 1
}

# Never let graphify auto-detect a cloud LLM backend.
local_env() {
  env -u OPENAI_API_KEY -u ANTHROPIC_API_KEY -u GEMINI_API_KEY -u GOOGLE_API_KEY \
      -u DEEPSEEK_API_KEY -u KIMI_API_KEY -u MOONSHOT_API_KEY -u OPENROUTER_API_KEY \
      -u GROQ_API_KEY -u XAI_API_KEY -u OLLAMA_HOST \
      "$@"
}

keep_out_of_git() {
  local repo="$1"
  git -C "$repo" rev-parse --is-inside-work-tree >/dev/null 2>&1 || return 0
  if git -C "$repo" check-ignore -q graphify-out/ 2>/dev/null; then return 0; fi
  local excl; excl="$(git -C "$repo" rev-parse --git-path info/exclude)"
  case "$excl" in /*) ;; *) excl="$repo/$excl";; esac
  mkdir -p "$(dirname "$excl")"
  grep -qxF 'graphify-out/' "$excl" 2>/dev/null || echo 'graphify-out/' >> "$excl"
  echo "run-graphify: added graphify-out/ to $excl (local only)"
}

resolve_repo() {
  local d="${1:-.}"
  [ -d "$d" ] || { echo "run-graphify: repo dir not found: $d" >&2; exit 2; }
  (cd "$d" && pwd)
}

need_graph() {
  local repo="$1"
  [ -s "$repo/graphify-out/graph.json" ] || { echo "run-graphify: no graph yet; run: $0 build $repo" >&2; exit 3; }
}

metrics() {
  local repo="$1" g="$1/graphify-out/graph.json"
  need_graph "$repo"
  python3 - "$repo" <<'PY'
import json, os, subprocess, sys
repo = sys.argv[1]
out = os.path.join(repo, "graphify-out")
g = json.load(open(os.path.join(out, "graph.json")))
nodes, links = g.get("nodes", []), g.get("links", g.get("edges", []))
comms = {n.get("community") for n in nodes if n.get("community") is not None}
try:
    head = subprocess.run(["git", "-C", repo, "rev-parse", "--short=8", "HEAD"], capture_output=True, text=True).stdout.strip()
except Exception:
    head = "?"
print("repo: %s" % repo)
print("graph built_at_commit: %s   repo HEAD: %s" % (g.get("built_at_commit", "?"), head))
print("nodes: %d   edges: %d   communities: %d" % (len(nodes), len(links), len(comms)))
for f in ("graph.json", "GRAPH_REPORT.md", "graph.html"):
    p = os.path.join(out, f)
    print("%-16s %s" % (f, ("%d bytes" % os.path.getsize(p)) if os.path.exists(p) else "missing"))
PY
  (cd "$repo" && local_env "$GRAPHIFY" god-nodes --top 5)
}

cmd="${1:-}"; [ $# -gt 0 ] && shift || true
case "$cmd" in ""|-h|--help|help) usage; exit 0;; esac
GRAPHIFY="$(find_graphify)"

case "$cmd" in
  build)
    repo="$(resolve_repo "${1:-.}")"; keep_out_of_git "$repo"
    (cd "$repo" && local_env "$GRAPHIFY" extract . --code-only && local_env "$GRAPHIFY" cluster-only . --no-label)
    metrics "$repo" ;;
  update)
    repo="$(resolve_repo "${1:-.}")"; keep_out_of_git "$repo"
    if [ -s "$repo/graphify-out/graph.json" ]; then
      (cd "$repo" && local_env "$GRAPHIFY" update . && local_env "$GRAPHIFY" cluster-only . --no-label)
    else
      (cd "$repo" && local_env "$GRAPHIFY" extract . --code-only && local_env "$GRAPHIFY" cluster-only . --no-label)
    fi
    metrics "$repo" ;;
  metrics)
    metrics "$(resolve_repo "${1:-.}")" ;;
  god)
    repo="$(resolve_repo "${1:-.}")"; need_graph "$repo"; shift || true
    (cd "$repo" && local_env "$GRAPHIFY" god-nodes "$@") ;;
  cycles)
    repo="$(resolve_repo "${1:-.}")"; need_graph "$repo"
    (cd "$repo" && local_env "$GRAPHIFY" cycles) ;;
  impact|affected|callers|callees|explain|query|tests|outline|def|importers)
    [ $# -ge 1 ] || { echo "run-graphify: $cmd needs an argument" >&2; exit 2; }
    arg="$1"; shift
    repo="$(resolve_repo "${1:-.}")"; need_graph "$repo"
    [ "$cmd" = affected ] && cmd=impact
    sub="$cmd"; [ "$cmd" = impact ] && sub=affected
    extra=(); [ "$cmd" = impact ] && extra=(--depth 3)
    (cd "$repo" && local_env "$GRAPHIFY" "$sub" "$arg" "${extra[@]}") ;;
  *)
    echo "run-graphify: unknown command: $cmd" >&2; usage; exit 2 ;;
esac
