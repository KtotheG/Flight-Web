# Toolbox Index

Master registry of every reusable script, test harness, static gate, AI audit job, workflow and Graphify helper, mapped back to the playbook(s) that require it. Rule: **every new tool, script, template or doc is added here and tied to a playbook rule in the same PR** (Fix the Playbook, not the chat).

Playbooks: **WEB** = `playbooks/flight-web-release-audit.md`, **RUN** = `playbooks/flight-runner-ci-guard.md`, **MSI** = `playbooks/msi-runner-ops.md`.

## Graphify (local, free, open-source `graphifyy`)
| ID | Item | Location | Required by |
|---|---|---|---|
| TB-GRAPHIFY | `run-graphify.sh`: build/update/query local graph (code-only AST, no LLM, API keys unset); `god`, `impact`, `callers`, `callees`, `tests`, `metrics` | `toolbox/run-graphify.sh` | WEB STEP 1, R8, DM1; RUN STEP 1, G10, DM1; MSI STEP 3 |
| TB-GRAPHIFY-INSTALL | `install-graphify-msi.sh`: user-local venv `~/flight-toolbox/graphify-venv`, zero sudo, clean uninstall | `toolbox/install-graphify-msi.sh` | MSI STEP 3, M5, M8; WEB R8 |
| TB-GRAPHIFY-VENV | Box install: `/workspace/flight-toolbox/graphify-venv` (graphifyy 0.9.132, Apache-2.0) | box | WEB R8, RUN G10 |
| TB-GRAPHIFY-OUT | Local indexes `graphify-out/{graph.json,GRAPH_REPORT.md,graph.html}` for Flight-Web @ `78643b3d` and Flight-Runner @ `bf7b3f02` | `/workspace/flight-toolbox/repos/<repo>/graphify-out/` (gitignored) | WEB DM1, RUN DM1 |

## MSI candidate CI (KtotheG/Flight-Runner, branch `grok/msi-isolated-candidate-ci`)
| ID | Item | Location | Required by |
|---|---|---|---|
| TB-CI-MSI | `flight-isolated-candidate-ci-msi.yml`: isolated self-hosted candidate CI, `contents: read`, exact-SHA pins, push-triggered on `grok/msi-isolated-candidate-ci` | Flight-Runner `.github/workflows/` | WEB STEP 3, R3; RUN STEP 4, G5 |
| TB-CI-WEB | Job `flight-web-baseline` (MSI-control): all Python `unittest` + all JS `.cjs` + all Chromium browser suites, 0 skipped, exact-SHA check | same workflow | WEB DM3, R2, R5 |
| TB-STATIC-WEB | Job `flight-web-static-audit` (MSI-control): ruff gate, bandit `-ll` medium/high, eslint errors/warnings, HTML/CSS/viewport sanity, live HTTP contract smoke | same workflow | WEB DM4, V4 |
| TB-AI-WEB | Job `flight-web-ai-audit` (MSI-ai): `qwen2.5-coder:7b` adversarial audit of exact diff vs published head, chunk-splitting retry, fail closed | same workflow | WEB DM5, G4 |
| TB-GUARD-82 | Job `portal-oneshot-82` (MSI-control): exact SHA, file-scope diff vs `main`, permission/trigger/runner assertions, `scripts/test_portal_oneshot_82_guard.py` 37 tests | same workflow + `grok/fix-82-claim-guard` | RUN DM3, DM5, G1, G2, G6 |
| TB-AI-82 | Job `portal-oneshot-82-ai-audit` (MSI-ai): `qwen2.5-coder:7b` audit of exact PR diff, chunk-splitting retry, fail closed | same workflow | RUN DM4, G4 |
| TB-ONESHOT-82 | `flight-portal-oneshot-82.yml`: manual-dispatch one-shot with durable single-use claim guard (`contents: read`, claim `actions: read`) | Flight-Runner `.github/workflows/` | RUN G1, G2, G6 (never dispatched as a test) |

## Flight-Web tests (KtotheG/Flight-Web, candidate `grok/v35-final-candidate` @ `78643b3d`)
| ID | Item | Location | Required by |
|---|---|---|---|
| TB-WEB-BROWSER | Chromium browser suites incl. `tests/v35-iphone-comprehensive-audit-browser.cjs`, `tests/v34-landscape-audit-browser.cjs`, `tests/v34-codex-hold-browser.cjs`, `tests/v32-browser.cjs`, `tests/v31-final-audit-browser.cjs`, `tests/v31-hold-browser.cjs`, `tests/v30-browser.cjs`, `tests/v29-portrait-controls-browser.cjs`, `tests/responsive-hud-browser.cjs`, `tests/retina-cloud-browser.cjs`, `tests/observed-precip-browser.cjs` | Flight-Web `tests/*browser*.cjs` | WEB DM3, V1-V3, P2, P3, P5, P7 |
| TB-VIEWPORTS | `tests/viewport-coverage-regression.cjs` + landscape/portrait viewport matrices (375x812, 390x844, 844x390, 932x430, 768x1024) | Flight-Web `tests/` | WEB V1-V3 |
| TB-WEB-JS | JS regression suites (`tests/*.cjs`, 45 total incl. browser) e.g. follow, long-press, mobile shell/geo, replay, aircraft truth/provenance, weather freshness | Flight-Web `tests/` | WEB DM3 |
| TB-WEB-PY | Python unit/regression tests (`tests/test_*.py`) incl. `test_server.py`, `test_adsb_failover_audit.py`, `test_tiles_reports_geocode_audit.py`, `test_v31_fallback_regression.py`, `test_v32_atis_regression.py`, `test_v34_codex_hold_regression.py` | Flight-Web `tests/` | WEB DM3, P1 |
| TB-LIVE-CONTRACT | Live-endpoint payload verification (ATIS/METAR/TAF/route: no raw JSON or `{}` leaks) inside `flight-web-static-audit` | Flight-Runner candidate CI | WEB V4, DM4, P5, P6 |
| TB-SAFARI | Physical iPhone Safari check of the staged candidate before publish (human/device verification) | real device | WEB DM8, R1, P8 |

## Review, autonomy and operations
| ID | Item | Location | Required by |
|---|---|---|---|
| TB-REVIEW | Exact-head independent PR review (Codex, Gemini Code Assist, external reviewers); merge with `gh pr merge --merge --match-head-commit <sha>` | GitHub PRs | WEB DM8, R1, R4, R6; RUN DM8 |
| TB-LISTEN | Bounded GitHub PR listener routines (comment/review/merge/close events; auto-delete on close) | lead bot routines | WEB R7; RUN G8, DM7 |
| TB-HEARTBEAT | 5-minute `systemd` user heartbeat timer dispatching `flight-autonomy-watch.yml` | MSI WSL2 | MSI M2; RUN G7 |
| TB-RUNNERS | `MSI-Flight` (`flight-local`), `MSI-control` (`flight-control`), `MSI-ai` (`flight-ai`) systemd runner services | MSI WSL2 | MSI M1 |
| TB-OLLAMA | Local Ollama `qwen2.5-coder:7b` at `127.0.0.1:11435`, models `/mnt/d/FlightAI/models`; `scripts/check-flight-local-models.sh` | MSI WSL2 | MSI STEP 4, M7 |
| TB-GH | GitHub connector `push_files` (has `workflow` scope) for `.github/workflows/*.yml` changes | connector | RUN G3; WEB STEP 3 |
| TB-AUTONOMY | `flight-autonomy-watch.yml`, `flight-autonomy-recovery.yml`, `flight-reserve-validation.yml` (least privilege, 3-lane reserve, fail closed) | Flight-Runner `.github/workflows/` | RUN G2, G7 |

## Changelog
- 1.0 (2026-12-21): Initial registry.
