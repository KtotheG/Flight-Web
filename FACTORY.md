# FACTORY.md — Project Factory Override (Factory Pin: v4.5 Final)

Thin local override for one project. It may tighten the master Factory v4.5 Final floors, never loosen them.
Precedence: Owner spend/safety/kill-switch > Tier-0 circuit breakers > Master security & merge floors > Project DONE MEANS > Master defaults > this file.

## Identity
- **Repository:** `KtotheG/Flight-Web`
- **Factory Pin:** v4.5 Final
- **Base branch:** `main`
- **Staging branch:** `staging` (not yet created)  **Live branch:** `main`
- **Lead orchestrator identity:** Flight lead agent (non-admin where server rulesets exist)

## Runners (free self-hosted only; zero hosted-minute CI)
| Lane | Runner | Label |
| --- | --- | --- |
| CI / gates | `<local-ci-runner>` | `flight-local` (MSI) or repository variable `FACTORY_CI_LABEL` |
| Control / watchdog | `<control-runner>` | `flight-control` |
| Local model | `<local-ai-runner>` | `flight-ai` or repository variable `FACTORY_AI_LABEL` |

- **Local model:** `qwen2.5-coder:7b` (MSI RTX 2060 6 GB) unless `FACTORY_AUDIT_MODEL` names another allowlisted model.
- **Runner status:** No self-hosted runner is registered on this repository (checked 2026-12-23). Do not register runners or change repository settings without owner approval. Workflows target the MSI flight-local lane and will queue until a runner that serves this repository exists.
- If this repository has no self-hosted runner, do not register runners or change repository settings without owner approval. Workflows stay prepared for the self-hosted lanes and activation-bearing workflows land disabled.

## Independent reviewers (required allowlist)
- **Reviewer logins:** `<none configured yet>`
- A CLEAR counts only as a structured line `VERDICT: CLEAR` by an allowlisted reviewer on the exact head SHA. A later non-CLEAR review on that SHA by an allowlisted reviewer cancels it. Substring matches such as `UNCLEAR` never count.

## Required check
- `Lenses 1-5: Trusted Base Gates, Required Tests & Bound CI Receipt` (candidate-ci job name), unless overridden with `--required-check`.

## Paid-minute budget
- **Budget period:** month
- **Paid-minute budget:** 0 minutes of GitHub-hosted runner time (zero hosted-minute CI) plus 0 paid orchestrator/API units unless the owner opts in.
- **Measurement:** hosted minutes = sum of `billable` milliseconds reported by `GET /repos/KtotheG/Flight-Web/actions/runs/{run_id}/timing` for runs whose jobs used a GitHub-hosted runner label (`ubuntu-*`, `windows-*`, `macos-*`), divided by 60000 and rounded up per job. Self-hosted runner time is free and is not counted. Paid orchestrator usage is the owner-visible usage meter for the period.
- **Tiers:** Green < 60%, Yellow 60–80%, Red > 80% of the budget.
- **paid_escalation:** `false` (default). The controller refuses `--paid-escalation` while this is false.

## Earned automerge
- Unlocked only by controller-verified evidence: `proof.blocked >= 1` and `proof.clean_merges >= 3`. Manual `record-proof` never counts. Handwritten receipt files are never trusted.

## Activation
- Activation-bearing workflows (watchdog, schedules, workers) land disabled where the base cannot be server-pinned.

## Project-specific tightenings
- <none>

## Staged workflows (Flight-Web)
- `.github/workflows-disabled/factory-v45-gates.yml.disabled` and `.github/workflows-disabled/flight-web-tests.yml.disabled` are the self-hosted (`flight-local`) workflows, staged disabled.
- They were staged outside `.github/workflows/` because the available push credential has no `workflow` scope and this repository has no registered self-hosted runner.
- To activate: move both files into `.github/workflows/` with the `.yml` suffix, using a credential with `workflow` scope, after a runner that serves this repository exists and the owner approves.
