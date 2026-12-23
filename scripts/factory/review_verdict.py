#!/usr/bin/env python3
"""Shared review-verdict logic (v4.5 Final, corrected).

A review counts as CLEAR only when ALL hold:
- the review author login is in the required independent-reviewer allowlist;
- the review is bound to the exact head SHA (commit_id == head);
- the review body contains a structured verdict line exactly equal to "VERDICT: CLEAR"
  (after stripping surrounding whitespace and optional Markdown quote/bold markers);
- the review state is COMMENTED or APPROVED.
Substring matches such as "UNCLEAR", "CLEARLY", or a bare "CLEAR" do not count.
A later review on the same head SHA by an allowlisted reviewer that is not a structured CLEAR
(including CHANGES_REQUESTED, DISMISSED, or any body without "VERDICT: CLEAR") cancels an earlier CLEAR.
"""
import re

CLEAR_LINE = re.compile(r'^(?:>\s*)?(?:\*\*|__)?VERDICT:\s*CLEAR(?:\*\*|__)?$')
ANY_VERDICT_LINE = re.compile(r'^(?:>\s*)?(?:\*\*|__)?VERDICT:\s*([A-Z_ ]+?)(?:\*\*|__)?$')


def parse_allowlist(csv):
    items = [x.strip().lower() for x in (csv or '').split(',') if x.strip()]
    return items


def body_is_structured_clear(body):
    verdicts = []
    for raw in (body or '').splitlines():
        line = raw.strip()
        m = ANY_VERDICT_LINE.match(line)
        if m:
            verdicts.append(m.group(1).strip())
    if not verdicts:
        return False
    # Any structured non-CLEAR verdict in the same body wins (fail closed).
    return all(v == 'CLEAR' for v in verdicts)


def evaluate_reviews(reviews, head_sha, allowlist):
    """Return (clear: bool, detail: str). reviews: list of GitHub review objects in API order."""
    if not allowlist:
        return False, 'reviewer allowlist is required and empty'
    allowed = set(a.lower() for a in allowlist)
    clear = False
    seen = 0
    detail = 'no allowlisted review on exact head'
    ordered = sorted(reviews or [], key=lambda r: (r.get('submitted_at') or '', r.get('id') or 0))
    for rv in ordered:
        login = ((rv.get('user') or {}).get('login') or '').lower()
        if login not in allowed:
            continue
        if rv.get('commit_id') != head_sha:
            continue
        state = rv.get('state')
        if state == 'PENDING':
            continue
        seen += 1
        if state in ('COMMENTED', 'APPROVED') and body_is_structured_clear(rv.get('body')):
            clear = True
            detail = f'structured VERDICT: CLEAR by {login} on {head_sha[:8]}'
        else:
            clear = False
            detail = f'later non-CLEAR review by {login} on {head_sha[:8]} (state={state}) cancels CLEAR'
    if seen == 0:
        return False, detail
    return clear, detail
