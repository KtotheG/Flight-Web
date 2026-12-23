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
- Submit your verdict as a GitHub review on the exact head SHA of this pull request.
- End that review with exactly one verdict line, on its own line, in this exact form:
  VERDICT: CLEAR
  or
  VERDICT: NOT CLEAR
- Use VERDICT: CLEAR only when the diff is clean with zero real defects.
- Use VERDICT: NOT CLEAR when any real defect remains.
- The only accepted passing verdict is the exact line VERDICT: CLEAR. A bare CLEAR, UNCLEAR, CLEARLY, or any other wording is not accepted.
```
