# Playbook: Flight-Web Release & Audit

- **Repo:** `KtotheG/Flight-Web` (live Safari web app "Airspace Personal", https://airspace-personal.apps.grok.bot)
- **Live auto-publish branch:** `cursor/publish-airspace-0a25` (PR #1). Merging here publishes live via Grok Build.
- **Owner of this playbook:** Flight Core (lead). Version 1.1, 2026-12-21.
- **Loop:** Playbook -> Toolbox -> DONE MEANS -> **Fix the Playbook, not the chat**.

## GOAL
Ship verified, zero-regression `Flight-Web` updates to the same live URL without piecemeal releases: every candidate is staged, fully audited on the exact commit SHA by the free MSI runners and independent reviewers, checked on a real iPhone in Safari, and only then merged to `cursor/publish-airspace-0a25`.

## STEPS
1. **Graphify impact check before editing.** Run `toolbox/run-graphify.sh build <repo>` (or `update`), then `toolbox/run-graphify.sh god <repo>`, `impact <symbol> <repo>`, `callers <symbol> <repo>` and `tests <symbol> <repo>` for every function/file you plan to change. Record the blast radius (callers, affected panels, covering tests) in the staging PR description. `graphify-out/` must stay gitignored.
2. **Stage on a separate branch.** Create `grok/vXX-<slug>` from the current head of `cursor/publish-airspace-0a25` and open a PR **against** `cursor/publish-airspace-0a25`. NEVER push unreviewed commits directly to `cursor/publish-airspace-0a25` or `main`. Implement the fix plus a permanent regression test for it (Toolbox).
3. **Run full local + free self-hosted MSI candidate CI.** Pin the candidate's exact SHA in `KtotheG/Flight-Runner` `.github/workflows/flight-isolated-candidate-ci-msi.yml` on `grok/msi-isolated-candidate-ci` (push workflow YAML through the GitHub connector `push_files` if `gh` lacks `workflow` scope). Jobs: `flight-web-baseline` and `flight-web-static-audit` on `MSI-control` (`flight-control`), `flight-web-ai-audit` on `MSI-ai` (`flight-ai`). Zero GitHub-hosted minutes.
4. **Repeat fresh audits after every fix until zero findings remain.** Any code change creates a new SHA: re-pin it and re-run all three MSI jobs, plus the strict post-fix audit (live-endpoint payload verification + real-Chromium iPhone portrait/landscape + iPad with every panel open). Do not reuse evidence from an older SHA.
5. **Post full MSI evidence on the staging PR.** Run ID/link, runner name, exact head SHA, baseline summary (JS pass/total, browser suites, skipped 0, Python OK), static summary line (`ruff`, `bandit`, `eslint`, `live_rc`), AI audit result (lines audited, findings, call failures), and viewport screenshots where relevant.
6. **Gate the merge.** Require exact-head independent review `CLEAR` on the final SHA **and** the physical iPhone Safari check. Only then merge into `cursor/publish-airspace-0a25` with `gh pr merge <n> --merge --match-head-commit <sha>`. Never `--delete-branch`, never force-push shared branches. Attach a bounded GitHub PR listener to the staging PR so a `CLEAR`/`HOLD` verdict wakes the lead automatically.

## RULES
Each rule names the Toolbox item that enforces or supports it (see `toolbox/INDEX.md`).

### Branching, CI and review gates
- **R1 Staging before publish.** Never push an unreviewed candidate directly to `cursor/publish-airspace-0a25`; stage on `grok/vXX-<slug>`, get green MSI CI + exact-head independent `CLEAR` + real iPhone Safari check first. (TB-CI-WEB, TB-REVIEW)
- **R2 Exact SHA everywhere.** Every check, log and review must name the exact staged head SHA; evidence from any other SHA does not count. (TB-CI-WEB)
- **R3 Zero GitHub-hosted Actions minutes.** All builds, browser suites, static gates and AI audits run on the free self-hosted MSI runners (`MSI-control`, `MSI-ai`, `MSI-Flight`). (TB-CI-MSI)
- **R4 Zero Grok Bot adversarial audit pass.** Do not spend Grok Bot minutes on a post-fix adversarial audit; rely on free MSI jobs plus external zero-bot-usage auditors (Gemini Code Assist on GitHub PRs, Codex when quota allows, ChatGPT read-only cross-checks). (TB-CI-WEB, TB-AI-WEB, TB-REVIEW)
- **R5 Fresh audit after every fix,** repeated until no more fixes are needed. (TB-CI-WEB)
- **R6 Merge pin.** Merge only with `--match-head-commit <sha>` after `CLEAR`; never push to `main`, never delete branches. (TB-REVIEW)
- **R7 Autonomy.** The lead acts without pausing for routine approvals, delegates heavy work to MSI, issues an explicit execution order right after delegating, and uses bounded PR listeners instead of polling. Escalate to Keith only for material scope, cost or safety decisions. (TB-LISTEN, TB-HEARTBEAT)
- **R8 Local Graphify as discovery aid.** Query the local code graph before editing to spot hubs and callers quickly, and always pair it with targeted search and tests (static AST parsing is an aid, not proof of 100% coverage); never commit `graphify-out/`; never use cloud Graphify or any LLM backend for indexing. (TB-GRAPHIFY, TB-GRAPHIFY-INSTALL)

### Product rules (Keith's requirements)
- **P1 Failover & honest fallback:** never accept "unavailable" prematurely—when a source fails or a tile/data block is missing, fail over quickly to secondary and tertiary free sources across all layers (base map, clouds, radar, METAR, weather) and aircraft feeds. If every free source genuinely runs out of reliable data, show that honestly in plain text rather than faking data or leaking raw JSON/`{}`. (TB-WEB-PY: `tests/test_adsb_failover_audit.py`, `tests/test_v31_fallback_regression.py`, `tests/v31-fallback-regression.cjs`)
- **P2 Plane noses point along heading.** Aircraft markers are small heading-rotated plane icons; details only on tap; a tapped plane's card offers Follow. (TB-WEB-JS, TB-WEB-BROWSER)
- **P3 Crisp day/night map.** Sharp imagery by day; night uses the sharp daytime satellite darkened to a night tone with city-lights glow. No paid imagery (no Google Earth). (TB-WEB-BROWSER)
- **P4 Constraints:** no SD card, no aircraft photo database, free no-key data sources only, no paid services; `KtotheG/Flight-Web` stays isolated from `KtotheG/Flight` (7B firmware repo). (TB-STATIC-WEB bandit/ruff, code review)
- **P5 Two-color flight path (followed planes):** red solid line = flown track ("where we've been"); green dashed line = planned route ahead ("where we're going"), with a clear legend so they remain distinguishable without color alone—drawn strictly only when real IFR waypoint data is available for the followed plane, never straight lines. (TB-WEB-BROWSER, TB-LIVE-CONTRACT route payload)
- **P6 Airline/route card:** show airline and origin/destination for aircraft with a filed plan using free adsbdb.com -> hexdb.io lookup, labeled as a callsign route, as visible labeled fields. (TB-LIVE-CONTRACT)
- **P7 UI cleanliness:** no address bar on the map (home stays saved but not shown); no black attribution bars; followed plane turns a bright color; the black radar/METAR info box fades away after 5 seconds; one-finger drag and two-finger pinch zoom work in portrait and landscape. (TB-WEB-BROWSER)
- **P8 Devices:** must work on iPhone and iPad Air 2 (oldest target) in portrait and landscape; keep the same live URL and live aircraft/weather feeds; never create a new app or unpublish. (TB-WEB-BROWSER, TB-SAFARI)

### Viewport and payload gates
- **V1 iPhone portrait** 375x812 and 390x844: real Chromium, every panel open, zero clipped controls, readable UX.
- **V2 iPhone landscape** 844x390 and 932x430: base-map tiles underneath FAA Sectional border voids (no black holes); honest ADS-B scan pill (never falsely shown when live aircraft cover the view); full-viewport height with no black band below the footer; de-cluttered aircraft labels clipped inside the map frame.
- **V3 iPad** 768x1024: every panel open, zero clipped controls, no overflow.
- **V4 Live-endpoint payloads:** ATIS/METAR/TAF/route and other live endpoints never leak raw JSON or empty `{}`; failures show a readable fallback.
- (V1-V4 enforced by TB-WEB-BROWSER: `tests/v35-iphone-comprehensive-audit-browser.cjs`, `tests/v34-landscape-audit-browser.cjs`, `tests/viewport-coverage-regression.cjs`; TB-STATIC-WEB live contract smoke.)

### Fix the Playbook, not the chat
- **F1** Whenever a bug escapes (for example the v34 iPhone landscape issues that passed MSI gates), do not only patch code: in the **same PR**, add the missing Toolbox test/check and add a `DONE MEANS` marker (or tighten a rule) here, and register the new tool in `toolbox/INDEX.md`.
- **F2** Bump the playbook version and note the escaped bug in the changelog at the bottom.

## DONE MEANS
A Flight-Web release is done only when every marker below is proven on the exact final staged SHA:

- [ ] **DM1 Graphify:** local Graphify impact check completed before edit as a discovery aid paired with targeted search/tests (callers/God nodes/blast radius recorded); `graphify-out/` gitignored and not committed.
- [ ] **DM2 Exact SHA:** exact staged commit SHA verified across all checks; `grok/vXX-*` PR open against `cursor/publish-airspace-0a25`; no unreviewed commit on `cursor/publish-airspace-0a25` or `main`.
- [ ] **DM3 Baseline:** `flight-web-baseline` green on `MSI-control`: all Python unit tests + all JS/Chromium browser tests pass with 0 skipped, explicitly covering iPhone portrait (`375x812`, `390x844`), iPhone landscape (`844x390`, `932x430`: base-map tiles under FAA Sectional border voids, honest ADS-B scan pill, full-viewport height with no black band below footer, de-cluttered clipped aircraft labels), and iPad (`768x1024`) with every panel open and zero clipped controls.
- [ ] **DM4 Static + live contract:** `flight-web-static-audit` green on `MSI-control`: `ruff` gate 0, `bandit` medium+high 0, `eslint` 0 errors/0 warnings, syntax failures 0, and live-endpoint payload verification 0 failures (no raw JSON or empty `{}` leaks on ATIS/METAR/TAF/route).
- [ ] **DM5 AI audit:** `flight-web-ai-audit` green on `MSI-ai` (`qwen2.5-coder:7b`; `deepseek-r1:8b` permanently prohibited): exact diff against the published head audited with 0 blocker/high findings and 0 call failures.
- [ ] **DM6 Product rules:** P1-P8 hold on the candidate (failover, heading noses, crisp day/night, constraints, two-color path, route card, UI cleanliness, devices/URL).
- [ ] **DM7 Evidence posted:** full MSI evidence (run link, runner, SHA, summaries) posted on the staging PR.
- [ ] **DM8 Review + device:** exact-head independent PR review `CLEAR` on the final SHA **and** physical iPhone Safari verification passed, before merging to `cursor/publish-airspace-0a25` with `--match-head-commit <sha>` and publishing live.
- [ ] **DM9 Playbook fixed:** any bug that escaped earlier gates has its new Toolbox test and DONE MEANS/rule update in the same PR.

## Changelog
- 1.1 (2026-12-21): Refined R8/DM1 (Graphify as discovery aid paired with search/tests), P1 (honest plain-text fallback after exhausting secondary/tertiary free failover), and P5 (solid vs dashed line styles + legend alongside red/green for followed planes with real IFR waypoints). Confirmed P6 (Airline/Departure/Arrival) kept.
- 1.0 (2026-12-21): Initial playbook consolidating Flight-Web rules through v35 (PR #12 staged at `78643b3d`), including the v34 iPhone landscape escapes (Sectional border voids, false ADS-B scan pill, black band below footer, label pile-up) as permanent landscape markers.
