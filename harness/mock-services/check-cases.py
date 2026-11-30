#!/usr/bin/env python3
"""Checks that every case's PROMPT states what its provided services document.

Usage: harness/mock-services/check-cases.py [<cases-dir>]

For every endpoint whose latency can reach a minute or more (the calls rubrics score a time
budget for), its `latency_text` must appear verbatim in every PROMPT of the case, and the
longest duration named in that text must equal the latency's upper bound. Also checks that a
case's PROMPT bodies are identical apart from the language sentence.
"""

import json
import re
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from server import parse_range  # noqa: E402

UNITS = {"second": 1, "minute": 60, "hour": 3600, "day": 86400, "week": 604800}
LONG_CALL_SECONDS = 60


def durations_in(text):
    """Returns every duration in seconds named in plain English, such as '5 minutes' or 'an hour'."""
    found = []
    for amount, unit in re.findall(r"\b(\d+|a|an)\s+(second|minute|hour|day|week)s?\b", text):
        found.append((1 if amount in ("a", "an") else int(amount)) * UNITS[unit])
    return found


def check_case(case_dir):
    problems = []
    prompts = {path.name: path.read_text() for path in sorted(case_dir.glob("PROMPT.*.md"))}
    bodies = {re.sub(r" Use (Python|TypeScript|Go|Java|Rust)\.", "", text) for text in prompts.values()}
    if len(bodies) > 1:
        problems.append("PROMPT bodies differ beyond the language sentence")
    spec_path = case_dir / "services.json"
    if not spec_path.exists():
        return problems
    spec = json.loads(spec_path.read_text())
    for service in spec.get("services", []):
        for endpoint in service["endpoints"]:
            if "latency" not in endpoint:
                continue
            high = parse_range(endpoint["latency"])[1]
            if high < LONG_CALL_SECONDS:
                continue
            ident = f"{service['name']}.{endpoint['name']}"
            text = endpoint.get("latency_text", "")
            for name, prompt in prompts.items():
                if text not in prompt:
                    problems.append(f"{ident}: latency_text {text!r} is not in {name}")
            named = durations_in(text)
            if not named or max(named) != high:
                problems.append(f"{ident}: latency_text {text!r} names {named}, latency upper bound is {high}s")
    return problems


def main():
    cases = Path(sys.argv[1]) if len(sys.argv) > 1 else Path(__file__).resolve().parents[2] / "cases"
    failed = 0
    for case_dir in sorted(path for path in cases.iterdir() if path.is_dir() and path.name.startswith("C")):
        problems = check_case(case_dir)
        if problems:
            failed += 1
            for problem in problems:
                print(f"FAIL  {case_dir.name}: {problem}")
        else:
            print(f"ok    {case_dir.name}")
    print("ALL OK" if not failed else f"{failed} cases FAILED")
    sys.exit(1 if failed else 0)


if __name__ == "__main__":
    main()
