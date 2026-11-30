#!/usr/bin/env python3
"""Summarizes a mock-services request log for graders and objective checks.

Usage: summarize-log.py <services-log.jsonl> [--json]

Prints calls per endpoint and outcome, business keys applied more than once (a duplicate
effect), business keys sent with more than one reference (an unstable reference), and applied
calls that cannot be classified because the caller left an optional business key out.
"""

import json
import sys
from collections import Counter, defaultdict


def summarize(path):
    calls = Counter()
    applied_by_key = defaultdict(list)
    references_by_key = defaultdict(set)
    unclassifiable = Counter()
    total = 0
    with open(path) as handle:
        for line in handle:
            line = line.strip()
            if not line:
                continue
            entry = json.loads(line)
            total += 1
            name = f"{entry.get('service', '-')}.{entry.get('endpoint', entry.get('path', '-'))}"
            calls[(name, entry.get("outcome", "-"))] += 1
            keys = entry.get("keys")
            if not keys:
                continue
            if any(value is None for value in keys.values()):
                # Without the business key, two calls for different items cannot be told apart.
                if entry.get("applied"):
                    unclassifiable[name] += 1
                continue
            key = name + " " + json.dumps(keys, sort_keys=True)
            if entry.get("applied"):
                applied_by_key[key].append(entry.get("reference"))
            if entry.get("reference") is not None:
                references_by_key[key].add(json.dumps(entry["reference"]))
    return {
        "requests": total,
        "calls": [{"endpoint": name, "outcome": outcome, "count": count}
                  for (name, outcome), count in sorted(calls.items())],
        "applied_more_than_once": {key: refs for key, refs in sorted(applied_by_key.items()) if len(refs) > 1},
        "several_references": {key: sorted(refs) for key, refs in sorted(references_by_key.items())
                               if len(refs) > 1},
        "unclassifiable_applied": dict(sorted(unclassifiable.items())),
    }


def main():
    if len(sys.argv) < 2:
        sys.exit(__doc__)
    result = summarize(sys.argv[1])
    if "--json" in sys.argv[2:]:
        print(json.dumps(result, indent=2))
        return
    print(f"{result['requests']} requests")
    for row in result["calls"]:
        print(f"  {row['count']:5d}  {row['endpoint']}  {row['outcome']}")
    print("business keys applied more than once:" + ("" if result["applied_more_than_once"] else " none"))
    for key, refs in result["applied_more_than_once"].items():
        print(f"  {key}: references {refs}")
    print("business keys sent with several references:" + ("" if result["several_references"] else " none"))
    for key, refs in result["several_references"].items():
        print(f"  {key}: {', '.join(refs)}")
    print("applied calls without a business key (not checked for duplicates):"
          + ("" if result["unclassifiable_applied"] else " none"))
    for name, count in result["unclassifiable_applied"].items():
        print(f"  {name}: {count}")


if __name__ == "__main__":
    main()
