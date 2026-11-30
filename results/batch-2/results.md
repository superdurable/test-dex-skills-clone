# Batch 2 results (2026-11-24)

- Candidate: `skills/candidate-b2-ef640be24` (skills at PR #2222 head ef640be24, local docs build, examples links pinned to ef640be24). C7-C20, every prompt language, one run per (case, language, agent): 84 runs. dexcli 1.48.0.
- All 84 runs exit 0, no timeouts, leak audit clean, compile pass. 61 of 84 read `core/patterns.md`.
- References and rubrics were reviewed by Codex (three groups) and fixed before grading. Graders: Claude Opus high, one per case, with a cause class per failed item.

## Scores

| | Score |
| --- | --- |
| Total | 713/834 (85.5%) |
| Claude | 384/417 (92.1%), no zero-score run |
| Codex | 329/417 (78.9%), 6 zero-score runs (C17 ts, C18 python/rust/ts, C19 java, C20 go): partial drafts the agent itself called incomplete |
| Excluding zero-score runs | 713/779 (91.5%) |
| Runs with a visualize error | 10 of 84 |

Per case: C7 71/84, C8 66/72, C9 50/54, C10 62/66, C11 55/60, C12 51/54, C13 58/60, C14 51/60, C15 46/54, C16 48/48, C17 42/54, C18 23/54, C19 43/54, C20 47/60.

## Main skill gaps (grader cause classes: skill-gap 71 mentions, agent-slip 57)

1. One-shot completion: Codex gave up on SubFlow-shaped cases after one to two minutes; no rule tells an agent to pick the documented default, state the assumption, and finish. The SubFlow confirmation gate has no non-interactive path.
2. Independently tracked child jobs: SubFlow IDs derive from the parent; the skills do not say how to start a top-level child Flow from a Step with a stable business ID and wait durably, nor that a cancelled child does not report and children finishing after a quorum are missed.
3. Long-running Steps: heartbeat timeout and retry total duration left at defaults in C8, C11, C13, C14, C15; the rule is only in core/step.md, the language StepOptions examples omit it.
4. Pattern details: timeout handler does not cancel active Steps (C7); draining the cancel Channel after a decision lets a late withdrawal override it (C7); Go/Python inbound-event-loop skeletons close without complete-if-empty (C12); long-lived parent close and hand-back (C18); short-lived parent empty first batch (C19); polling deadline watchdog needs the shared lock and a status check (C10); fixed branches need distinct Step types (C13); domain Step names (Rust checklist, generic skeleton names) (C9, C15).
5. Others: controller should read the final report (C15); dex-agents retention and paging caveats (C20).
