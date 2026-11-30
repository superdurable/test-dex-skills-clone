# Batch 1 results (2026-11-24)

- Candidate: `skills/candidate-b1-349c5ad51` (branch skills/app-builder-multi-language 349c5ad51), local docs build of the same docs tree, examples links pinned to 349c5ad51. All six cases, every prompt language, one run per (case, language, agent): 38 runs.
- Baseline: `skills/baseline-main-06defb761`, live docs, held-out cases C2, C4, C5, C6 only: 24 runs.
- Claude Sonnet medium, Codex gpt-6.1-terra medium. dexcli 1.48.0 (Java and Rust visualize on). All runs exit 0, no timeouts.
- Leak audit: one void (candidate C1 go codex-1 cloned the Dex repository into /tmp and read `examples/go/products/customer-refund`, the C1 answer source); rerun as codex-2, clean.
- Graders: Claude Opus high, ten groups (C1, C3, and per held-out case one TS+Python group and one third-language group), owner rule T10.

## Held-out cases (not used for tuning)

| Case | Baseline | Candidate |
| --- | --- | --- |
| C2 stock transfer | 83/84 | 84/84 |
| C4 budget revision | 80/84 | 83/84 |
| C5 supplier confirmation | 62/78 | 77/78 |
| C6 print order | 64/66 | 65/66 |
| Total | 289/312 (92.6%) | 309/312 (99.0%) |
| Claude | 148/156 | 154/156 |
| Codex | 141/156 | 155/156 |
| Runs with a visualize error | 18 of 24 | 0 of 24 |
| Runs that read `core/patterns.md` | 8 of 24 | 17 of 24 |

## Tuned cases (candidate only)

| Case | Candidate |
| --- | --- |
| C1 expense approval | 129/130; no language given: TypeScript in 2 of 2 |
| C3 auction bids | 92/96 |
| All six cases | 530/538 (98.5%), 0 of 38 runs with a visualize error |

## Remaining candidate failures (8 items in 38 runs)

| Run | Item | What happened |
| --- | --- | --- |
| C1 go codex | 5 | Decision RPC publishes without an atomic "decided" record; the loser learns only through a controller wait |
| C3 python claude | 5 | Close reads pending bids, then completes gracefully: a gap instead of complete-if-channels-empty |
| C3 python codex | 8 | Retention deletes one chunk too many when `current` is empty |
| C3 ts codex, C3 rust codex | 2 | Bid RPC and the waiting Step lock the same Attribute |
| C4 python codex | 10 | Random Flow ID per start, so a repeated start is a second run |
| C5 python claude | 2 | Execute treats "no Channel result" as expiry without checking the Timer |
| C6 ts claude | 8 | Controller reads stored Attributes through an RPC instead of a Client read |

No failure class repeats across cases except the locked-RPC bid design (C3 Codex, 2 runs).

Conclusion: the merge bar is met on the held-out cases (+6.4 points, no case worse, visualize errors 18 to 0) and the candidate scores 98.5% over all of batch 1.
