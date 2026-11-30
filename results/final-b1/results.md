# Final round, batch 1 regression (2026-11-25)

- Candidate: `skills/candidate-final-99e7eba48`, same setup as `runs/final-b2`. C1-C6, 38 runs.
- Two runs voided by the leak audit: C1 go codex and C2 java claude each fetched the product example that the answer key is built from (customer-refund, money transfer) from the public repo. 36 runs graded.

## Scores

| | batch-1 candidate (349c5ad51) | final (99e7eba48) |
| --- | --- | --- |
| Total | 98.5% | 478/508 (94.1%) |
| Claude | | 247/255 (96.9%) |
| Codex | | 231/253 (91.3%) |
| Excluding the zero-score run | | 478/492 (97.2%) |

Per case: C1 112/114, C2 67/70, C3 76/96, C4 84/84, C5 74/78, C6 65/66.

## Regression

- C3 ts codex scored 0/16: it read the deferred-close caveat (#2230) that PR #2232 added to the Inbound event loop text, concluded a Channel cannot guarantee no lost bids, and delivered only design notes. The caveat is a close corner case and belongs in the Developer reference; round-3 fixes move it there.

## Other notes

- C2: the skills require testing the route after retry exhaustion and keeping real durations, without saying how; one run shortened a one-hour retry to five seconds.
- C4 and C9 python compile "fail" were harness false failures (flat or relative imports); fixed in b6fc77b.
- C6 reference answer sets no heartbeat timeout; the rubric passes the runs that set it.
