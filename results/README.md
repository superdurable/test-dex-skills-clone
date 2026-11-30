# Dex skills behavior-test results

This directory holds the graded outputs of every Dex skills behavior-test round from pilot-1 to r17, assembled from the local archive. Each run is one agent (Claude or Codex) building one case in one prompt language with a given skills label.

This public copy leaves out each run's `transcript.jsonl` and `stderr.log`, because they record the test machine's environment. Local home-directory paths in `meta.json`, `audit.json`, and other files read `<home>`. Everything else is as graded.

## Layout

- `results/<round>/<label>/<case>/<lang>/<agent>-<n>/` holds a run matched to its agent. The label is the skills build under test, such as `baseline-main-<sha>` or `candidate-...`. The label level is an addition to the original plan: the same case, language, and agent appear under both a baseline and a candidate label in pilot-1, round-2, and batch-1, so paths would collide without it.
- `results/<round>/blinded/<case>/<lang>/<id>/` holds a run whose agent could not be recovered. It has the grading files only.
- `results/<round>/summary.tsv` has one line per run: `case`, `lang`, `agent` (`claude`, `codex`, or `blinded`), `id` (the blinded grading id), `rubric_passed`, `rubric_total`, `label`, `match`, `run`. A run without `score.json` has empty rubric columns.
- `results/<round>/results.md`, `scores.tsv`, `grading-map.tsv` and the per-label `summary.txt` exist for the early rounds that were tracked in `runs/` before.

Per run: `workspace/` (the agent's code), `score.json`, `grader-notes.md`, `job.json`, and, when the full output exists, `meta.json`, `audit.json`, `objective.json`, `objective.log`, `reads.json`, `stderr.log`, `transcript.jsonl`, and `services-*` files. Runs from pilot-1 to final-b2 were committed earlier without `job.json` or `transcript.jsonl` and keep their original files.

## How it was built

Sources, all read only: blinded grading copies (`grading/<round>/<id>/`), full run outputs (`rounds/<round>/<label>/<case>/<lang>/<agent>-<n>/`, r9 and later), the grading maps that survived, and the tracked `runs/` tree.

- pilot-1, round-2, batch-1, batch-2, final-b1, final-b2: their grading copies are empty, so the tracked `runs/` content was moved here with `git mv`. Hidden directories (virtual environments) and one built executable were dropped from those workspaces.
- r5-b1, r5-b2: grading copies plus the grading maps. There is no workspace for these rounds.
- r6, r7, r8: grading copies only. Their maps and full outputs are lost, so every run is blinded.
- r9 and later: each grading copy was matched to the full output of the same round, case, and language.
  - `map`: the grading map lists the run (r5, r17, r17c, r17-fix, and the early rounds).
  - `hash`: a SHA-256 over the workspace's files (relative path plus bytes) is equal on both sides and unique. Hidden directories and the exclusions below are removed before hashing. On the rounds with a known map (r17 family, 122 runs) this method agreed on every run.
  - `objective`: used where no workspace exists on either side (r9 to r12 and the r13p probes). The grading `job.json` objective (compile, visualize, language, Flow files, visualize diagnostics, ignoring harness notes with local paths) must equal exactly one full `objective.json` in the same round, case, and language, and no other grading copy in that group may share it. On the rounds with a workspace hash for comparison, every objective match agreed with the hash (369 of 369). This method is weaker than the hash. Reject it by filtering the `match` column.
  - `blinded`: no unique match. These runs stay under `blinded/`.
- Rounds `r13p-m` and `r14-b2` have full outputs but no grading copies, and `r3` has only empty grading directories. They are not included. Harness checks (`mockcheck-*`, `review-mock-harness.*`) are not rounds and are skipped. Full outputs without a grading copy (voided runs, isolation checks) are not included.

## Exclusions

Hidden directories inside a workspace, `node_modules/`, `target/`, `venv/`, `__pycache__/`, `build/`, `dist/`, binary executables and object files, `*.db` and `*.sqlite*` files, logs over 5 MB, `runner.log`, `.env` files other than `.env.example`, and any file over 20 MB. The repository `.gitignore` also keeps Python `*.egg-info/` metadata out.

## Scores

Overall, Claude, and Codex are rubric items passed divided by rubric items total over scored runs. A run without `score.json` is counted in Runs but not in Scored. The Claude and Codex columns cover only runs matched to an agent. Rounds with a baseline and a candidate label mix both in the overall figure, so use the per-label table to compare them.

The score computation reproduces the totals recorded earlier: batch-1 baseline held-out cases 289/312, batch-1 candidate over all cases 530/538, and every line of `final-b1` and `final-b2` `scores.tsv`.

| Round | Runs | Scored | Map | Hash | Objective | Blinded | Overall | Claude | Codex |
|---|---|---|---|---|---|---|---|---|---|
| pilot-1 | 20 | 20 | 20 | 0 | 0 | 0 | 85.8% | 95.1% | 76.5% |
| round-2 | 42 | 42 | 42 | 0 | 0 | 0 | 91.4% | 96.5% | 86.4% |
| batch-1 | 62 | 62 | 62 | 0 | 0 | 0 | 96.4% | 97.4% | 95.3% |
| batch-2 | 84 | 84 | 84 | 0 | 0 | 0 | 85.5% | 92.1% | 78.9% |
| final-b1 | 38 | 36 | 38 | 0 | 0 | 0 | 94.1% | 96.9% | 91.3% |
| final-b2 | 84 | 84 | 84 | 0 | 0 | 0 | 90.4% | 96.2% | 84.7% |
| r5-b1 | 38 | 38 | 38 | 0 | 0 | 0 | 99.4% | 99.6% | 99.3% |
| r5-b2 | 83 | 83 | 83 | 0 | 0 | 0 | 92.1% | 94.4% | 89.9% |
| r6-b1 | 38 | 38 | 0 | 0 | 0 | 38 | 98.3% | n/a | n/a |
| r6-b2 | 84 | 84 | 0 | 0 | 0 | 84 | 91.1% | n/a | n/a |
| r7-b1 | 38 | 38 | 0 | 0 | 0 | 38 | 97.6% | n/a | n/a |
| r7-b2 | 84 | 84 | 0 | 0 | 0 | 84 | 91.3% | n/a | n/a |
| r8-b1 | 38 | 38 | 0 | 0 | 0 | 38 | 97.8% | n/a | n/a |
| r8-b2 | 84 | 84 | 0 | 0 | 0 | 84 | 94.3% | n/a | n/a |
| r9-b1 | 37 | 37 | 0 | 0 | 31 | 6 | 97.7% | 98.2% | 97.6% |
| r9-b2 | 82 | 82 | 0 | 0 | 80 | 2 | 96.8% | 96.9% | 96.6% |
| r9-b2x | 2 | 2 | 0 | 0 | 2 | 0 | 100.0% | 100.0% | n/a |
| r10-b1 | 38 | 38 | 0 | 0 | 36 | 2 | 95.7% | 98.0% | 94.1% |
| r10-b2 | 83 | 83 | 0 | 1 | 78 | 4 | 96.8% | 97.2% | 96.0% |
| r10-b2x | 1 | 1 | 0 | 0 | 1 | 0 | 88.9% | 88.9% | n/a |
| r11-b1 | 37 | 37 | 0 | 0 | 32 | 5 | 97.7% | 99.1% | 95.5% |
| r11-b1x | 1 | 1 | 0 | 0 | 1 | 0 | 92.9% | n/a | 92.9% |
| r11-b2 | 84 | 84 | 0 | 0 | 80 | 4 | 95.7% | 96.0% | 95.0% |
| r12-b1 | 38 | 38 | 0 | 0 | 34 | 4 | 98.7% | 98.7% | 98.3% |
| r12-b2 | 82 | 82 | 0 | 0 | 74 | 8 | 96.0% | 95.6% | 95.6% |
| r12-b2x | 1 | 1 | 0 | 0 | 1 | 0 | 100.0% | n/a | 100.0% |
| r12-b2y | 1 | 1 | 0 | 0 | 1 | 0 | 88.9% | n/a | 88.9% |
| r13-b1 | 38 | 38 | 0 | 38 | 0 | 0 | 96.1% | 97.8% | 94.5% |
| r13-b2 | 84 | 84 | 0 | 82 | 2 | 0 | 92.1% | 92.0% | 92.3% |
| r13p-h | 24 | 24 | 0 | 0 | 22 | 2 | 90.7% | 93.5% | 87.1% |
| r13p-m2 | 11 | 11 | 0 | 0 | 11 | 0 | 91.0% | 91.7% | 90.2% |
| r13p-m3 | 1 | 1 | 0 | 0 | 1 | 0 | 77.8% | n/a | 77.8% |
| r13p-m4 | 57 | 36 | 0 | 0 | 15 | 42 | 92.8% | 95.5% | 92.2% |
| r13p-m5 | 12 | 12 | 0 | 0 | 12 | 0 | 92.0% | 91.4% | 92.6% |
| r15-b1 | 38 | 38 | 0 | 38 | 0 | 0 | 95.2% | 96.7% | 93.8% |
| r15-b2 | 84 | 82 | 0 | 84 | 0 | 0 | 94.2% | 94.2% | 94.2% |
| r15-b2x | 1 | 1 | 0 | 0 | 1 | 0 | 100.0% | 100.0% | n/a |
| r15-b2y | 1 | 1 | 0 | 1 | 0 | 0 | 100.0% | n/a | 100.0% |
| r16-c3 | 3 | 3 | 0 | 3 | 0 | 0 | 95.8% | n/a | 95.8% |
| r16-low | 36 | 32 | 0 | 36 | 0 | 0 | 95.4% | 96.5% | 94.4% |
| r17-b1 | 19 | 19 | 19 | 0 | 0 | 0 | 94.1% | n/a | 94.1% |
| r17-b2 | 41 | 41 | 41 | 0 | 0 | 0 | 96.2% | n/a | 96.2% |
| r17-fix | 1 | 1 | 1 | 0 | 0 | 0 | 100.0% | n/a | 100.0% |
| r17c-b1 | 19 | 19 | 19 | 0 | 0 | 0 | 97.8% | 97.8% | n/a |
| r17c-b2 | 42 | 42 | 42 | 0 | 0 | 0 | 95.1% | 95.1% | n/a |
| Total | 1816 | 1787 | 573 | 283 | 515 | 445 | | | |

Runs without `score.json`: 2 in final-b1, 21 in r13p-m4, 2 in r15-b2, 4 in r16-low.

## Blinded rounds

r6-b1, r6-b2, r7-b1, r7-b2, r8-b1, r8-b2 are fully blinded. Partly blinded: r9-b1, r9-b2, r10-b1, r10-b2, r11-b1, r11-b2, r12-b1, r12-b2, r13p-h, r13p-m4. Blinded runs have no known agent or label, so they count only in the Overall column.

Baseline and candidate figures for rounds that hold both labels or blinded runs:

| Round | Label | Runs | Overall | Claude | Codex |
|---|---|---|---|---|---|
| pilot-1 | baseline-main-06defb761 | 10 | 85.8% | 95.1% | 76.5% |
| pilot-1 | candidate-app-builder-12e8a4256 | 10 | 85.8% | 95.1% | 76.5% |
| round-2 | baseline-main-06defb761 | 14 | 80.5% | 92.9% | 68.1% |
| round-2 | candidate-r2-8d66c8782 | 28 | 96.9% | 98.2% | 95.6% |
| batch-1 | baseline-main-06defb761 | 24 | 92.6% | 94.9% | 90.4% |
| batch-1 | candidate-b1-349c5ad51 | 38 | 98.5% | 98.9% | 98.1% |
| r9-b1 | baseline-main-d36441fa2 | 31 | 97.9% | 98.2% | 97.6% |
| r9-b1 | blinded | 6 | 96.6% | n/a | n/a |
| r9-b2 | baseline-main-d36441fa2 | 80 | 96.8% | 96.9% | 96.6% |
| r9-b2 | blinded | 2 | 100.0% | n/a | n/a |
| r10-b1 | baseline-main-ab5917f76 | 36 | 96.1% | 98.0% | 94.1% |
| r10-b1 | blinded | 2 | 88.5% | n/a | n/a |
| r10-b2 | baseline-main-ab5917f76 | 79 | 96.6% | 97.2% | 96.0% |
| r10-b2 | blinded | 4 | 100.0% | n/a | n/a |
| r11-b1 | baseline-main-dd5815223 | 32 | 97.3% | 99.1% | 95.5% |
| r11-b1 | blinded | 5 | 100.0% | n/a | n/a |
| r11-b2 | baseline-main-dd5815223 | 80 | 95.5% | 96.0% | 95.0% |
| r11-b2 | blinded | 4 | 100.0% | n/a | n/a |
| r12-b1 | candidate-r12-a7c3e02bc-localdocs | 34 | 98.5% | 98.7% | 98.3% |
| r12-b1 | blinded | 4 | 100.0% | n/a | n/a |
| r12-b2 | candidate-r12-a7c3e02bc-localdocs | 74 | 95.6% | 95.6% | 95.6% |
| r12-b2 | blinded | 8 | 100.0% | n/a | n/a |
| r13p-h | candidate-r13probe-heading-localdocs | 22 | 90.3% | 93.5% | 87.1% |
| r13p-h | blinded | 2 | 95.5% | n/a | n/a |
| r13p-m4 | candidate-r13probe-must2-localdocs | 15 | 93.8% | 95.5% | 92.2% |
| r13p-m4 | blinded | 42 | 91.9% | n/a | n/a |

Every other round has a single label: see the label column of its `summary.tsv`.
