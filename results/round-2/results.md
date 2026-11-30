# Round 2 results (2026-11-24)

- Baseline: `skills/baseline-main-06defb761`, one new run per (case, language, agent).
- Candidate: `skills/candidate-r2-8d66c8782` (branch skills/app-builder-multi-language 8d66c8782: routing table and most-missed rules in both SKILL.md files, after the Codex review fixes), two runs per (case, language, agent).
- Cases: C1-expense-approval (ts, python, go, unspecified), C3-auction-bids (ts, python, rust). Claude Sonnet medium, Codex gpt-6.1-terra medium. 42 runs, all exit 0, no timeouts, leak audit 42/42 clean, compile 42/42 pass. dexcli 1.47.20 (Rust visualize skipped).
- Graders: Claude Opus high, one per (case, prompt language) group of 6 blinded runs, owner rule T10 (shortened deadline in tests fails the deadline item).
- Pilot-1 scores are not mixed in: these graders judged baseline and candidate runs side by side.

## Totals

| | Baseline | Candidate |
| --- | --- | --- |
| All runs | 182/226 (80.5%), 14 runs | 438/452 (96.9%), 28 runs |
| ts, python, unspecified | 129/162 (79.6%) | 315/324 (97.2%) |
| Runs with a visualize error diagnostic | 6 of 14 | 1 of 28 |
| No language given | Go (both agents) | TypeScript (4 of 4) |

## Per (case, language, agent)

| Case | Lang | Agent | Baseline (n=1) | Candidate (n=2) |
| --- | --- | --- | --- | --- |
| C1 | go | claude | 15/16 | 30/32 |
| C1 | go | codex | 15/16 | 30/32 |
| C1 | python | claude | 15/16 | 32/32 |
| C1 | python | codex | 12/16 | 32/32 |
| C1 | ts | claude | 16/16 | 31/32 |
| C1 | ts | codex | 12/16 | 32/32 |
| C1 | unspecified | claude | 15/17 | 34/34 |
| C1 | unspecified | codex | 14/17 | 34/34 |
| C3 | python | claude | 14/16 | 32/32 |
| C3 | python | codex | 8/16 | 29/32 |
| C3 | rust | claude | 15/16 | 32/32 |
| C3 | rust | codex | 8/16 | 31/32 |
| C3 | ts | claude | 15/16 | 31/32 |
| C3 | ts | codex | 8/16 | 28/32 |

## Target items (failing runs / runs)

| Item | Baseline | Candidate | Target (halve the rate) |
| --- | --- | --- | --- |
| C1 #2 deadline mechanism | 5/8 | 1/16 | met |
| C1 #10 Flow owns decisions and status | 3/8 | 2/16 | met |
| C1 #14 no wall clock | 4/8 | 0/16 | met |
| C3 #2 no lock on concurrent bids | 3/7 | 1/14 | met |
| C3 #3 one Channel consumer | 3/7 | 0/14 | met |
| C3 #7 load only the current chunk | 4/7 | 6/14 | not met (57% to 43%) |
| C3 #9 read only the needed chunks | 6/7 | 2/14 | met |

C3 #7: the candidate routes bids through a Channel, and the consuming Step then loads the whole AttributeMap. The skill skeleton showed the RPC path loading only `chunks["current"]`, not the Step path. Fixed in 349c5ad51: both SKILL.md files say an append, in an RPC or in the consuming Step, loads only the current chunk.

## Routing (from reads.json)

| | Runs that read `core/patterns.md` |
| --- | --- |
| Baseline | 3 of 14 (Claude C3 only) |
| Candidate | 27 of 28 (Codex 13 of 14) |

## Remaining candidate failures

- C1 #10 (2): a decision RPC accepts the decision but the status changes only when the next Step runs.
- C1 #16 (2, Go): a Step named `initialize`.
- C1 #2 (1): deadline made a constructor parameter and shortened in a demo.
- C3 #7 (6), #9 (2): whole-map loads (see above).
- The three 8/16 runs (Codex C3 ts, python, rust) are all baseline runs with the locked-RPC design; no candidate run kept it.

Merge bar: met except C3 #7. Next: batch 1 on all six cases with 349c5ad51 and dexcli 1.48.0 (Java and Rust visualize), the held-out evidence being C2, C4, C5, C6.
