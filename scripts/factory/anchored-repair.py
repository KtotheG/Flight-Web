#!/usr/bin/env python3
"""Deterministic Anchored-Repair Patcher (v4.1 — Tier-0 Free Local Execution).

Security & Atomicity:
- Strict --repo-root containment via os.path.realpath (blocks absolute outside paths, .. traversal, symlink escapes).
- Full multi-file transaction: validates every anchor (and optional expected_sha256) before writing any file.
- Atomic per-file temp+replace with full multi-file rollback on any mid-transaction write error.
"""
import argparse
import difflib
import hashlib
import json
import os
import sys
import tempfile
from pathlib import Path


def resolve_contained(repo_root: Path, raw_file: str) -> Path:
    root_real = Path(os.path.realpath(repo_root))
    candidate = Path(raw_file)
    joined = candidate if candidate.is_absolute() else (root_real / candidate)
    resolved = Path(os.path.realpath(joined))
    try:
        resolved.relative_to(root_real)
    except ValueError as exc:
        raise PermissionError(f"path escapes repo root ({raw_file} -> {resolved} outside {root_real})") from exc
    return resolved


def atomic_write(target: Path, data: bytes, mode: int) -> None:
    fd, tmp_name = tempfile.mkstemp(dir=target.parent, prefix=".anchored-repair-")
    try:
        with os.fdopen(fd, "wb") as fh:
            fh.write(data)
        os.chmod(tmp_name, mode)
        os.replace(tmp_name, target)
    except BaseException:
        if os.path.exists(tmp_name):
            os.unlink(tmp_name)
        raise


def apply_edits(spec_path: Path, repo_root: Path, dry_run: bool, fail_after_writes: int = -1) -> int:
    edits = json.loads(spec_path.read_text(encoding="utf-8"))
    if not isinstance(edits, list) or not edits:
        print("FAIL: spec must be a non-empty JSON list", file=sys.stderr)
        return 2

    staged: dict[Path, str] = {}
    originals_bytes: dict[Path, tuple[bytes, int]] = {}
    originals_text: dict[Path, str] = {}

    for idx, item in enumerate(edits):
        if not isinstance(item, dict) or not {"file", "anchor", "replacement"} <= set(item):
            print(f"FAIL: edit #{idx} missing required keys (file, anchor, replacement)", file=sys.stderr)
            return 2
        try:
            target = resolve_contained(repo_root, str(item["file"]))
        except PermissionError as exc:
            print(f"FAIL: edit #{idx} blocked: {exc}", file=sys.stderr)
            return 1
        if not target.is_file():
            print(f"FAIL: edit #{idx} target file not found: {target}", file=sys.stderr)
            return 1
        if target not in staged:
            raw = target.read_bytes()
            mode = target.stat().st_mode & 0o777
            originals_bytes[target] = (raw, mode)
            text = raw.decode("utf-8")
            originals_text[target] = text
            staged[target] = text
        exp_sha = item.get("expected_sha256")
        if exp_sha:
            got_sha = hashlib.sha256(originals_bytes[target][0]).hexdigest()
            if got_sha != exp_sha:
                print(f"FAIL: edit #{idx} sha256 mismatch on {target}: got {got_sha}, expected {exp_sha}", file=sys.stderr)
                return 1
        anchor = item["anchor"]
        replacement = item["replacement"]
        if not anchor:
            print(f"FAIL: edit #{idx} has empty anchor", file=sys.stderr)
            return 2
        count = staged[target].count(anchor)
        if count != 1:
            print(f"FAIL: edit #{idx} on {target} expected 1 anchor match, found {count}", file=sys.stderr)
            return 1
        staged[target] = staged[target].replace(anchor, replacement, 1)

    written: list[Path] = []
    try:
        for write_idx, (target, new_text) in enumerate(staged.items()):
            diff = "".join(difflib.unified_diff(
                originals_text[target].splitlines(keepends=True),
                new_text.splitlines(keepends=True),
                fromfile=f"a/{target.name}",
                tofile=f"b/{target.name}",
            ))
            print(diff, end="")
            if not dry_run:
                if fail_after_writes >= 0 and write_idx >= fail_after_writes:
                    raise OSError(f"simulated mid-transaction write failure on file #{write_idx} ({target})")
                atomic_write(target, new_text.encode("utf-8"), originals_bytes[target][1])
                written.append(target)
    except BaseException as exc:
        print(f"FAIL: write transaction error ({exc}); rolling back {len(written)} file(s)...", file=sys.stderr)
        for prev in reversed(written):
            orig_raw, orig_mode = originals_bytes[prev]
            atomic_write(prev, orig_raw, orig_mode)
        return 1

    action = "validated (dry-run)" if dry_run else "applied transactionally"
    print(f"OK: {len(edits)} anchored edit(s) across {len(staged)} file(s) {action}.")
    return 0


def main() -> int:
    parser = argparse.ArgumentParser(description="Transactional, repo-contained exact-anchor patcher")
    parser.add_argument("spec", type=Path, help="Path to JSON edit specification")
    parser.add_argument("--repo-root", type=Path, default=Path.cwd(), help="Strict containment root")
    parser.add_argument("--dry-run", action="store_true", help="Preview unified diff without writing")
    parser.add_argument("--simulate-fail-after", type=int, default=-1, help="Test hook: fail after N writes to verify rollback")
    args = parser.parse_args()
    return apply_edits(args.spec, args.repo_root, args.dry_run, args.simulate_fail_after)


if __name__ == "__main__":
    raise SystemExit(main())
