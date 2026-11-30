# Final round, batch 2 cases (2026-11-25)

- Candidate: `skills/candidate-final-99e7eba48` (PR #2232 head 99e7eba48, local docs build, examples links pinned to main d3ed98ac2, dexcli built from main aae1220f7, RUN_NOTE appended). C7-C20, every prompt language, one run per (case, language, agent): 84 runs.
- 84 runs exit 0 except one timeout (C18 ts claude, graded as delivered). Leak audit clean for all.
- Graders: Claude Opus high, one per case, same brief as batch-2 plus SKILLS_DIR set to the candidate. Scores and notes are in each run directory.
- Not comparable one-to-one with batch-2: batch-2 had no RUN_NOTE, and every cell is n=1.

## Scores

| | batch-2 (ef640be24) | final (99e7eba48) |
| --- | --- | --- |
| Total | 713/834 (85.5%) | 754/834 (90.4%) |
| Claude | 384/417 (92.1%) | 401/417 (96.2%) |
| Codex | 329/417 (78.9%) | 353/417 (84.7%) |
| Zero-score runs | 6 (all Codex) | 4 (all Codex: C18 python/rust/ts, C20 go) |
| Excluding zero-score runs | 713/779 (91.5%) | 754/798 (94.5%) |
| visualize not pass | 10 | 14 (8 fail with errors, others skipped) |

Per case (batch-2 -> final): C7 71->81/84, C8 66->70/72, C9 50->53/54, C10 62->57/66, C11 55->59/60, C12 51->52/54, C13 58->60/60, C14 51->53/60, C15 46->51/54, C16 48->40/48, C17 42->52/54, C18 23->26/54, C19 43->53/54, C20 47->47/60.

## Zero-score runs

- C18 python codex: harness confound. Codex runs commands in a login zsh; /etc/zprofile path_helper put /usr/bin first, so `python3` was the system 3.9 and pip saw only the stray `dex-python-sdk` 0.0.1 (the only release allowing Python < 3.11). Fixed in harness b6fc77b (fake HOME `.zprofile`).
- C18 rust and ts codex: stopped after about two minutes with a partial application; both treated the child-identity stop and reconcile rules as unresolved blockers.
- C20 go codex: found that the Go agents core lacks turn cancellation and compaction, then stopped instead of writing the hand-built Flow that the Durable AI agents pattern describes.

## Skill gaps the graders named (2+ runs or a whole run)

- Drain an external Channel: no rule that the RPC only validates and publishes (2 runs); no routing row in App Builder (1 run built a Flow per event).
- Heartbeat trigger reads "silent for minutes"; two runs with a 2-3 minute call kept the one-minute default.
- First-win losers and cancelled join branches do not watch the cancel signal (core and Rust/Python references are silent; only TS says it).
- visualize: Java and Rust references lack a directive example; WaitFor built in a helper hides the Wait.

Single-run notes (partition-count comment, composite ID separator, discovery defaults overriding explicit requirements, deferred-choice locking) are in the run notes and were deferred.
