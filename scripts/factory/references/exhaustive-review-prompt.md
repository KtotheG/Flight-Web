# Exhaustive Single-Pass External Review Request

Paste this block into every external review PR description (and every manual handoff to ChatGPT / Claude):

```
EXHAUSTIVE SINGLE-PASS REVIEW REQUEST

Perform ONE complete, exhaustive review of EVERY changed file in this diff.
Report ALL bugs, security vulnerabilities, error-path gaps, edge cases, state/cache leaks,
UX/layout/control-scoping defects, and test mismatches in ONE severity-ranked list:

For each finding include: Severity (Blocker / High / Medium / Low), File & Line, Root Cause, and Concrete Fix.

IMPORTANT:
- Do NOT stop after the first 2-3 findings.
- Do NOT drip-feed issues across multiple rounds.
- If the diff is clean with zero real defects, explicitly state CLEAR for this exact head SHA.
```
