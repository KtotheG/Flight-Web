# Flight Playbooks, Toolbox & DONE MEANS

Canonical local master copy of the Flight AI Delegation setup (adopted 2026-12-21 at Keith's request). Mirrored into the repos on branch `grok/playbooks-toolbox`:
- `KtotheG/Flight-Web`: `playbooks/flight-web-release-audit.md`, `toolbox/`
- `KtotheG/Flight-Runner`: `playbooks/flight-runner-ci-guard.md`, `playbooks/msi-runner-ops.md`, `toolbox/`

## The AI Delegation loop
1. **Playbook** — one versioned playbook per recurring job, with **GOAL**, **STEPS**, **RULES** and **DONE MEANS**.
2. **Toolbox** — every approved script, test harness, static gate, AI audit job, template and doc is kept and registered in `toolbox/INDEX.md`, tied back to the playbook rules that require it.
3. **DONE MEANS** — hard pass/fail markers proven on the exact commit SHA. Nothing closes until every marker passes.
4. **Fix the Playbook, not the chat** — when a bug escapes or a run fails, add the missing Toolbox check and tighten the playbook rules / DONE MEANS in the same PR, so it cannot happen twice.

One lead agent (Flight Core) runs the playbooks and delegates heavy work to the free MSI runners and external reviewers.

## How local Graphify fits in
- Free, open-source, local CLI (`graphifyy`, Apache-2.0). No cloud account, no API keys.
- Installed on the box at `/workspace/flight-toolbox/graphify-venv`; on MSI user-local at `~/flight-toolbox/graphify-venv` via `toolbox/install-graphify-msi.sh`.
- Indexing is 100% local: `graphify extract . --code-only` (tree-sitter AST) + `graphify cluster-only . --no-label` (no LLM community naming). `run-graphify.sh` also unsets all LLM API keys.
- Output goes to a gitignored `graphify-out/` (`graph.json`, `GRAPH_REPORT.md`, `graph.html`).
- Step 1 of every playbook: query God nodes, callers and blast radius before editing, to save minutes and catch cross-file side effects.
- No Neo4j or FalkorDB.

## Quick reference
| Playbook | Job |
|---|---|
| `playbooks/flight-web-release-audit.md` | Flight-Web staged releases and strict audits through live publish |
| `playbooks/flight-runner-ci-guard.md` | Flight-Runner workflows, claim guards, isolated candidate CI |
| `playbooks/msi-runner-ops.md` | MSI WSL2 runners, heartbeat, Graphify toolbox, Fusion 360 teardown |

| Toolbox | Purpose |
|---|---|
| `toolbox/INDEX.md` | Master registry mapping every tool to its playbook(s) |
| `toolbox/run-graphify.sh` | Build/update/query the local Graphify graph |
| `toolbox/install-graphify-msi.sh` | User-local Graphify install for MSI WSL2 |

Local Graphify evidence: `/workspace/flight-toolbox/graphify-metrics.md`.
