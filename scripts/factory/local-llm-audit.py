#!/usr/bin/env python3
"""Lens 6: Advisory Chunked Local-LLM Full-File Auditor (v4.1).

Hardened guarantees:
- Pins approved local endpoint (127.0.0.1:11435 default) and model allowlist (explicit DeepSeek ban).
- Rejects truncated output (done_reason == 'length' or done != True) and enforces per-chunk input byte budget.
- Emits a machine-readable JSON coverage receipt proving chunks_covered == chunks_total.
- Explicitly labeled advisory (never sole merge sign-off).
"""
import argparse
import json
import os
import sys
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path

APPROVED_MODELS = {"qwen2.5-coder:7b", "qwen3.5:9b", "qwen3.5:9b-q8_0", "qwen3.8:27b", "qwen3.8:27b-q8_0", "qwen3-coder:30b", "qwen3-coder-next", "gemma4:12b", "devstral-small-2", "flint:40b"}
BANNED_SUBSTRINGS = ("deepseek",)
APPROVED_HOSTS = {"127.0.0.1", "localhost"}
SYSTEM_PROMPT = (
    "You are a strict adversarial code auditor. Inspect the code chunk for real bugs, "
    "security flaws, error-path gaps, state/cache leaks, or control-scoping defects. "
    'Respond ONLY with valid JSON: {"findings": [{"severity": "blocker|high|medium|low", '
    '"line": 1, "summary": "...", "fix": "..."}]}. Return {"findings": []} if clean.'
)


def validate_endpoint_and_model(endpoint: str, model: str) -> None:
    parsed = urllib.parse.urlparse(endpoint)
    if parsed.scheme not in ("http", "https") or (parsed.hostname or "").lower() not in APPROVED_HOSTS:
        raise ValueError(f"endpoint host not pinned to local loopback: {endpoint}")
    low = model.lower()
    if any(b in low for b in BANNED_SUBSTRINGS):
        raise ValueError(f"banned reasoning-loop model rejected: {model}")
    if model not in APPROVED_MODELS:
        raise ValueError(f"model {model!r} not in approved allowlist: {sorted(APPROVED_MODELS)}")


def chunk_lines(text: str, max_lines: int) -> list[tuple[int, str]]:
    lines = text.splitlines()
    chunks = []
    for start in range(0, len(lines), max_lines):
        numbered = "\n".join(f"{start + i + 1}: {ln}" for i, ln in enumerate(lines[start:start + max_lines]))
        chunks.append((start + 1, numbered))
    return chunks or [(1, "")]


def parse_response_body(body: dict) -> list[dict]:
    if body.get("done") is not True:
        raise ValueError(f"incomplete LLM response (done={body.get('done')!r})")
    done_reason = str(body.get("done_reason", "stop")).lower()
    if done_reason == "length":
        raise ValueError("truncated LLM output detected (done_reason=length)")
    content = body.get("message", {}).get("content", "")
    parsed = json.loads(content)
    findings = parsed.get("findings")
    if not isinstance(findings, list):
        raise ValueError("JSON response missing list key 'findings'")
    return findings


def audit_chunk(endpoint: str, model: str, path: str, start_line: int, code: str, num_ctx: int, timeout: int, max_chunk_bytes: int, mock_response_file: Path | None) -> list[dict]:
    if len(code.encode("utf-8")) > max_chunk_bytes:
        raise ValueError(f"chunk input exceeds byte budget ({len(code.encode('utf-8'))} > {max_chunk_bytes})")
    if mock_response_file is not None:
        body = json.loads(mock_response_file.read_text(encoding="utf-8"))
        return parse_response_body(body)
    payload = {
        "model": model,
        "stream": False,
        "format": "json",
        "options": {"num_ctx": num_ctx, "temperature": 0},
        "messages": [
            {"role": "system", "content": SYSTEM_PROMPT},
            {"role": "user", "content": f"File: {path} (starting at line {start_line})\n\n{code}"},
        ],
    }
    req = urllib.request.Request(
        f"{endpoint.rstrip('/')}/api/chat",
        data=json.dumps(payload).encode("utf-8"),
        headers={"Content-Type": "application/json"},
        method="POST",
    )
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        body = json.loads(resp.read().decode("utf-8"))
    return parse_response_body(body)


def main() -> int:
    parser = argparse.ArgumentParser(description="Fail-closed advisory chunked local-LLM auditor")
    parser.add_argument("files", nargs="+", type=Path)
    parser.add_argument("--endpoint", default=os.environ.get("OLLAMA_HOST", "http://127.0.0.1:11435"))
    parser.add_argument("--model", default=os.environ.get("LOCAL_AUDIT_MODEL", "qwen3.5:9b"))
    parser.add_argument("--num-ctx", type=int, default=int(os.environ.get("OLLAMA_CONTEXT_LENGTH", "8192")))
    parser.add_argument("--chunk-lines", type=int, default=180)
    parser.add_argument("--max-chunk-bytes", type=int, default=16000)
    parser.add_argument("--timeout", type=int, default=90)
    parser.add_argument("--mock-response", type=Path, default=None, help="Offline test fixture JSON")
    args = parser.parse_args()

    if args.num_ctx < 8192:
        print(f"FAIL: num_ctx={args.num_ctx} < 8192 (silent truncation risk)", file=sys.stderr)
        return 2
    try:
        validate_endpoint_and_model(args.endpoint, args.model)
    except ValueError as exc:
        print(f"FAIL: {exc}", file=sys.stderr)
        return 2

    all_findings = []
    call_failures = 0
    chunks_total = 0
    chunks_covered = 0
    for path in args.files:
        if not path.is_file():
            print(f"FAIL: file not found: {path}", file=sys.stderr)
            call_failures += 1
            continue
        text = path.read_text(encoding="utf-8", errors="replace")
        chunks = chunk_lines(text, args.chunk_lines)
        chunks_total += len(chunks)
        for start_line, chunk in chunks:
            try:
                found = audit_chunk(args.endpoint, args.model, str(path), start_line, chunk, args.num_ctx, args.timeout, args.max_chunk_bytes, args.mock_response)
                chunks_covered += 1
                for f in found:
                    f["file"] = str(path)
                    all_findings.append(f)
            except (urllib.error.URLError, TimeoutError, ValueError, json.JSONDecodeError) as exc:
                print(f"CALL_FAILURE: {path}:{start_line} -> {exc}", file=sys.stderr)
                call_failures += 1

    receipt = {
        "advisory": True,
        "sole_merge_signoff": False,
        "endpoint": args.endpoint,
        "model": args.model,
        "num_ctx": args.num_ctx,
        "chunks_total": chunks_total,
        "chunks_covered": chunks_covered,
        "coverage_complete": (chunks_total > 0 and chunks_covered == chunks_total),
        "call_failures": call_failures,
        "findings_count": len(all_findings),
        "findings": all_findings,
    }
    print(json.dumps(receipt, indent=2))
    return 0 if (receipt["coverage_complete"] and call_failures == 0 and not all_findings) else 1


if __name__ == "__main__":
    raise SystemExit(main())
