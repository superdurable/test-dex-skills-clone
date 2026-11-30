#!/usr/bin/env python3
"""Copies the runs of one or more round labels to opaque IDs for blind grading.

Usage: blind.py <round> <label> [<label> ...]

Reads runs/<round>/<label>/<case>/<lang>/<agent>-<n>/ and writes
/tmp/dexskills-grading/<round>/<id>/ with only workspace/, job.json
(case, language, and objective results; no label, agent, or skills info), and,
for a case with provided services, services-log.jsonl and services-summary.json.
The ID map goes to runs/<round>/grading-map.tsv, which graders never read.
Runs whose audit verdict is "void" are skipped and listed.
"""

import json
import secrets
import shutil
import sys
from pathlib import Path

REPO = Path(__file__).resolve().parent.parent
GRADING_ROOT = Path("/tmp/dexskills-grading")
# Objective-check fields that hold absolute paths, which name the label and agent.
PATH_FIELDS = ("workspace", "project", "workDir")


def strip_paths(objective):
    """Returns the objective result without fields that reveal the run's origin."""
    if not isinstance(objective, dict):
        return objective
    cleaned = {key: value for key, value in objective.items() if key not in PATH_FIELDS}
    notes = cleaned.get("notes")
    if isinstance(notes, list):
        # The dexcli version can reveal the arm of a two-arm round.
        cleaned["notes"] = [note for note in notes
                            if "/tmp/" not in str(note) and not str(note).startswith("dexcli:")]
    return cleaned


def read_grading_map(map_path):
    """Returns {(label, case, lang, run_name): run_id} from an existing map."""
    known = {}
    if map_path.exists():
        for line in map_path.read_text().splitlines():
            if line.strip():
                run_id, label, case_id, lang, _agent, run_name = line.split("\t")
                known[(label, case_id, lang, run_name)] = run_id
    return known


def main():
    if len(sys.argv) < 3:
        sys.exit(__doc__)
    round_name, labels = sys.argv[1], sys.argv[2:]
    round_dir = REPO / "runs" / round_name
    out_root = GRADING_ROOT / round_name
    out_root.mkdir(parents=True, exist_ok=True)
    map_path = round_dir / "grading-map.tsv"
    known = read_grading_map(map_path)
    rows, skipped, reused = [], [], 0
    for label in labels:
        for meta in sorted((round_dir / label).glob("*/*/*/meta.json")):
            job = meta.parent
            case_id, lang, run_name = job.relative_to(round_dir / label).parts
            agent = run_name.split("-")[0]
            audit_path = job / "audit.json"
            audit = json.loads(audit_path.read_text()) if audit_path.exists() else {}
            if audit.get("verdict") == "void":
                skipped.append(f"{label}/{case_id}/{lang}/{run_name}")
                continue
            if (label, case_id, lang, run_name) in known:
                # Already blinded by an earlier call: keep its ID and grading copy.
                reused += 1
                continue
            run_id = secrets.token_hex(4)
            dest = out_root / run_id
            if (job / "workspace").is_dir():
                # Arm B of a two-arm round writes check output to .checks/; it would reveal the arm.
                shutil.copytree(job / "workspace", dest / "workspace", ignore=shutil.ignore_patterns(".checks"))
            else:
                (dest / "workspace").mkdir(parents=True)
            # The provided mock services' request log shows how the solution called them.
            for name in ("services-log.jsonl", "services-summary.json"):
                if (job / name).is_file():
                    shutil.copy2(job / name, dest / name)
            objective_path = job / "objective.json"
            objective = strip_paths(json.loads(objective_path.read_text())) if objective_path.exists() else None
            (dest / "job.json").write_text(json.dumps({
                "run_id": run_id,
                "case": case_id,
                "prompt_language": lang,
                "objective": objective,
            }, indent=2) + "\n")
            rows.append([run_id, label, case_id, lang, agent, run_name])
    with map_path.open("a") as handle:
        for row in rows:
            handle.write("\t".join(row) + "\n")
    print(f"{len(rows)} runs blinded into {out_root}; map appended to {map_path}")
    if reused:
        print(f"{reused} runs were already in the map; kept their IDs")
    for item in skipped:
        print(f"skipped (void audit): {item}")


if __name__ == "__main__":
    main()
