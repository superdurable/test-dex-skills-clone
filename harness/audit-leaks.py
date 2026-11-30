#!/usr/bin/env python3
"""Audits one run's transcript for reads or fetches of the answer key.

Usage: audit-leaks.py <transcript.jsonl> <patterns-file> [<patterns-file> ...]

Each patterns file holds one rule per line: `void: <regex>` or
`report: <regex>`. Blank lines and lines starting with # are ignored.
A `void` hit means the run saw the answer key and must be discarded.
A `report` hit is legitimate but counted, such as reading any Dex example.

Only tool-call inputs are scanned (commands, file paths, URLs, queries),
not the model's prose. Exits 1 when any `void` rule matches.
"""

import json
import re
import sys
from pathlib import Path


def load_rules(paths):
    rules = []
    for path in paths:
        for number, raw in enumerate(Path(path).read_text().splitlines(), 1):
            line = raw.strip()
            if not line or line.startswith("#"):
                continue
            severity, _, pattern = line.partition(":")
            severity = severity.strip()
            if severity not in ("void", "report") or not pattern.strip():
                sys.exit(f"{path}:{number}: expected 'void: <regex>' or 'report: <regex>'")
            rules.append((severity, re.compile(pattern.strip()), f"{path}:{number}"))
    return rules


def tool_inputs(event):
    """Yields (tool name, input text) for every tool call in one event."""
    # Claude stream-json: assistant messages carry tool_use blocks.
    if event.get("type") == "assistant":
        for block in event.get("message", {}).get("content", []) or []:
            if isinstance(block, dict) and block.get("type") == "tool_use":
                yield block.get("name", "tool"), json.dumps(block.get("input", {}), ensure_ascii=False)
    # Codex exec --json: every completed item other than prose is a tool call.
    if event.get("type") in ("item.started", "item.completed"):
        item = event.get("item", {}) or {}
        if item.get("type") not in (None, "agent_message", "reasoning"):
            fields = {k: v for k, v in item.items() if k not in ("aggregated_output", "id", "status", "exit_code")}
            yield item.get("type", "item"), json.dumps(fields, ensure_ascii=False)


def main():
    if len(sys.argv) < 3:
        sys.exit(__doc__)
    transcript, rules = Path(sys.argv[1]), load_rules(sys.argv[2:])
    hits, seen = [], set()
    for line_number, raw in enumerate(transcript.read_text().splitlines(), 1):
        try:
            event = json.loads(raw)
        except json.JSONDecodeError:
            continue
        for tool, text in tool_inputs(event):
            for severity, pattern, origin in rules:
                match = pattern.search(text)
                if not match:
                    continue
                key = (severity, origin, text)
                if key in seen:
                    continue
                seen.add(key)
                hits.append({
                    "severity": severity,
                    "rule": origin,
                    "pattern": pattern.pattern,
                    "transcript_line": line_number,
                    "tool": tool,
                    "match": match.group(0),
                    "input": text[:300],
                })
    void_count = sum(1 for hit in hits if hit["severity"] == "void")
    report_count = len(hits) - void_count
    print(json.dumps({
        "transcript": str(transcript),
        "verdict": "void" if void_count else "clean",
        "void_hits": void_count,
        "report_hits": report_count,
        "hits": hits,
    }, ensure_ascii=False, indent=2))
    sys.exit(1 if void_count else 0)


if __name__ == "__main__":
    main()
