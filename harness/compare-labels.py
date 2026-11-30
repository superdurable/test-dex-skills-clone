#!/usr/bin/env python3
"""Compares graded labels of one round, such as the two arms of a two-arm round.

Usage: compare-labels.py <round> [<label> ...]      (default: every label in the map)

Reads runs/<round>/grading-map.tsv (written by blind.py), each graded
/tmp/dexskills-grading/<round>/<id>/score.json, and each run's meta.json.
Prints one JSON line per label: rubric score, failure causes and defects
(from grader-addendum-cause.md), agent-slip count, tokens, cost, and wall time,
each metric with its sample count, plus the same numbers per agent.

Codex reports no USD cost, so cost_usd of a mixed label covers Claude runs only.
"""

import json
import statistics
import sys
from datetime import datetime
from pathlib import Path

REPO = Path(__file__).resolve().parent.parent
GRADING_ROOT = Path("/tmp/dexskills-grading")
CLAUDE_TOKEN_KEYS = ("input_tokens", "cache_creation_input_tokens", "cache_read_input_tokens", "output_tokens")
# Codex: input_tokens already includes cached_input_tokens.
CODEX_TOKEN_KEYS = ("input_tokens", "output_tokens")


def parse_time(text):
    moment = datetime.fromisoformat(text.replace("Z", "+00:00"))
    return moment if moment.tzinfo is not None else None


def wall_seconds(meta):
    try:
        start, end = parse_time(meta["started_at"]), parse_time(meta["finished_at"])
    except (KeyError, AttributeError, TypeError, ValueError):
        return None
    if start is None or end is None:
        return None
    return (end - start).total_seconds()


def total_tokens(meta):
    usage = meta.get("usage")
    if not isinstance(usage, dict):
        return None
    keys = CODEX_TOKEN_KEYS if "cached_input_tokens" in usage else CLAUDE_TOKEN_KEYS
    values = [usage[key] for key in keys if isinstance(usage.get(key), (int, float))]
    return sum(values) if values else None


def rubric_summary(score):
    """Returns (passed, total, failed items), or None when the score has no valid rubric."""
    rubric = score.get("rubric") if isinstance(score.get("rubric"), dict) else {}
    items = [item for item in rubric.values() if isinstance(item, dict) and isinstance(item.get("pass"), bool)]
    failed = [item for item in items if item["pass"] is False]
    passed, total = score.get("rubric_passed"), score.get("rubric_total")
    if isinstance(passed, int) and isinstance(total, int) and total > 0:
        return passed, total, failed
    if items:
        return sum(1 for item in items if item["pass"]), len(items), failed
    return None


class Stats:
    def __init__(self):
        self.runs = self.graded = self.passed = self.total = 0
        self.causes, self.defects = {}, {}
        self.metrics = {"tokens": [], "cost_usd": [], "wall_seconds": []}

    def add_score(self, score):
        summary = rubric_summary(score)
        if summary is None:
            return
        passed, total, failed = summary
        self.graded += 1
        self.passed += passed
        self.total += total
        for item in failed:
            for field, counts in (("cause", self.causes), ("defect", self.defects)):
                value = item.get(field, "unclassified")
                counts[value] = counts.get(value, 0) + 1

    def add_meta(self, meta):
        cost = meta.get("total_cost_usd")
        for key, value in (("tokens", total_tokens(meta)),
                           ("cost_usd", cost if isinstance(cost, (int, float)) else None),
                           ("wall_seconds", wall_seconds(meta))):
            if value is not None:
                self.metrics[key].append(value)

    def to_json(self):
        out = {
            "runs": self.runs, "graded": self.graded,
            "rubric": f"{self.passed}/{self.total}",
            "rubric_rate": round(self.passed / self.total, 4) if self.total else None,
            "agent_slip": self.causes.get("agent-slip", 0),
            "causes": self.causes, "defects": self.defects,
        }
        for key, values in self.metrics.items():
            out[key] = {"n": len(values), "median": statistics.median(values) if values else None,
                        "sum": sum(values) if values else None}
        return out


def main():
    if len(sys.argv) < 2:
        sys.exit(__doc__)
    round_name, wanted = sys.argv[1], set(sys.argv[2:])
    round_dir = REPO / "runs" / round_name
    labels, by_agent, seen_ids, seen_jobs = {}, {}, set(), set()
    for number, line in enumerate((round_dir / "grading-map.tsv").read_text().splitlines(), 1):
        if not line.strip():
            continue
        run_id, label, case_id, lang, agent, run_name = line.split("\t")
        job = (label, case_id, lang, run_name)
        if run_id in seen_ids or job in seen_jobs:
            sys.exit(f"grading-map.tsv line {number}: duplicate entry {run_id} {'/'.join(job)}")
        seen_ids.add(run_id)
        seen_jobs.add(job)
        if wanted and label not in wanted:
            continue
        targets = (labels.setdefault(label, Stats()), by_agent.setdefault(label, {}).setdefault(agent, Stats()))
        score_path = GRADING_ROOT / round_name / run_id / "score.json"
        score = json.loads(score_path.read_text()) if score_path.exists() else None
        meta_path = round_dir / label / case_id / lang / run_name / "meta.json"
        meta = json.loads(meta_path.read_text()) if meta_path.exists() else None
        for stats in targets:
            stats.runs += 1
            if isinstance(score, dict):
                stats.add_score(score)
            if isinstance(meta, dict):
                stats.add_meta(meta)
    for label, stats in sorted(labels.items()):
        out = {"label": label, **stats.to_json()}
        out["by_agent"] = {agent: agent_stats.to_json() for agent, agent_stats in sorted(by_agent[label].items())}
        print(json.dumps(out))


if __name__ == "__main__":
    main()
