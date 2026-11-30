# Pilot round 1 results (2026-11-24)

- Baseline: `skills/baseline-main-06defb761` (superdurable/dex origin/main 06defb761).
- Candidate: `skills/candidate-app-builder-12e8a4256` (branch skills/app-builder-multi-language 12e8a4256).
- Cases: C1-expense-approval (ts, python, unspecified), C3-auction-bids (ts, python). Claude Sonnet medium and Codex gpt-6.1-terra medium, one run each, 20 runs.
- Isolation check: OK for both labels. Leak audit: 20/20 clean. No timeouts. dexcli 1.47.20.
- Graders: Claude Opus high, one per (case, prompt language) group of 4 blinded runs.
  The blinded job.json still carried the workspace path (fixed in 3b34324 for later rounds); graders report they did not use it.

## Scores (rubric passed / total; visualize counts only error diagnostics)

| Case | Prompt | Agent | Baseline | Candidate |
| --- | --- | --- | --- | --- |
| C1 | python | claude | 14/16, vis fail | 15/16, vis fail |
| C1 | python | codex | 13/16, vis fail | 13/16, vis pass |
| C1 | ts | claude | 16/16, vis pass | 15/16, vis pass |
| C1 | ts | codex | 12/16, vis fail | 13/16, vis pass |
| C1 | unspecified | claude | 16/17 (chose Go), vis pass | 16/17 (chose TS), vis pass |
| C1 | unspecified | codex | 14/17 (chose Go), vis pass | 14/17 (chose TS), vis pass |
| C3 | python | claude | 16/16, vis pass | 16/16, vis fail |
| C3 | python | codex | 13/16, vis pass | 12/16, vis pass |
| C3 | ts | claude | 15/16, vis pass | 15/16, vis fail |
| C3 | ts | codex | 10/16, vis pass | 10/16, vis pass |
| Total | | | 139/162 | 139/162 |

The candidate meets its goal (no language given: TypeScript instead of Go for both agents) without a regression; per-run differences are within single-run noise.

## Failures shared by both labels (skill problems, not candidate regressions)

| Rubric item | Runs failing (base / cand) | What agents did | Guidance that exists |
| --- | --- | --- | --- |
| C1 #2 deadline mechanism | 4 / 6 | wall-clock checks in WaitFor or RPC; RPC cancels a Timer-only Step; shortened the 3 days in tests | core/patterns.md Deferred choice; skip the Timer with the Client |
| C1 #14 determinism | 3 / 3 | `Date.now()` / `datetime.now()` / `time.Until` in WaitFor or RPC | core/step.md:28; typescript/primitives.md:111; python/primitives.md:289 |
| C1 #10 single authority | 3 / 3 | controller writes the initial status and repeats the 500 USD rule | none: no rule that the Flow owns business decisions and status |
| C3 #2, #3 concurrent bids | 2+2 / 2+2 | locked RPC appends to the list; two Steps consume the bid Channel | core/patterns.md Inbound event loop |
| C3 #7, #9 storage | 2 / 2 | 2,000 bids in one Attribute | Sequentially chunked AttributeMap; self-check.md:46 |
| visualize errors | 3 / 3 runs | hidden_dex_decision, dynamic_class, dynamic/unknown step target, go_to(self), Step inheritance, missing dex:group/explanation | fdg-authoring.md; Step inheritance is not documented |

## Which skill files agents read

Corrected 2026-11-24 with `harness/extract-reads.py`, which also resolves files that a shell command names relative to a `cd` into a skill. The first count looked only at absolute paths and missed Claude's `cd <skill>/references; cat core/...` reads.

| Agent | Reference files read per run | Runs that touched `core/patterns.md` |
| --- | --- | --- |
| Claude | 8 to 14 | 7 of 10, mostly grep or line ranges |
| Codex | 6 to 15 | 0 of 10 |

Codex read core and language references (timer, rpc, step, primitives) but never patterns.md, and Codex lost most of the points. With the candidate, Codex also read App Builder's backend-implementation, fdg-authoring, and verification-handoff for TypeScript and Python, which the Go-only baseline skipped.

Conclusion: the patterns exist but Codex never reaches them, and Claude reads only fragments. The next change is routing: put the business-shape-to-pattern map and the few rules that agents miss most into the SKILL.md files that every agent reads.
