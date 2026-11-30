# C2 stock transfer: rubric (grader only)

Reference: `origin/main` `06defb7614a3077912885de13c0c022e95102f9c`, adapted from
`examples/*/products/money-transfer`. The example has no idempotency references and no
readable state; the Stage B reference adds both. See `reference/SOURCES.md`.

Score each item pass or fail with a file and line as evidence. Objective checks are compile
or typecheck plus `dexcli visualize`; verify the controller by reading its client calls.

## Process

1. Quote: "Before anything changes, check that the source warehouse has enough units. If it
   does not, refuse the transfer without changing anything."
   Required: a first check before any write; on too few units the run ends as refused
   (`forceFail` or a graceful completion with a refused status) and no stage or reversal runs.
2. Quote: "A transfer has four stages, in this order". Required: the four effects run in the
   stated order, each in its own Step (each has its own retry and its own failure route).
   Fail: all four calls in one Execute, where a retry repeats earlier effects and the run
   cannot tell which were done.
3. Quote: "Keep trying each stage for up to 1 hour." Required: each stage Step has an Execute
   retry policy that keeps trying for about 1 hour (a total duration of 1 hour). Fail: a policy
   that gives up within minutes, or one that never gives up.
4. Quote: "If a stage still fails after 1 hour, reverse every stage that was already done".
   Required: each stage Step routes retry exhaustion (`ExecuteFailure` proceed-to, or the
   language's `onExecuteFailureProceedTo`) to a reversal Step. Fail: try/catch inside Execute
   that runs the reversal inline, or no route (the run just fails with effects left in place).
5. Quote: "so that stock and ledgers are as they were before". Required: the reversal undoes
   the completed stages in reverse order. Pass with either design:
   - tracks which stages completed (Attribute or the input carried forward) and undoes those;
   - calls every undo, where each undo is a no-op for a stage that was not done (reference).
   Fail: undoes stages that did not happen in a way that changes stock (for example adds units
   back that were never removed).
6. Quote: "and mark the transfer failed". Required: after reversal the run ends failed
   (`forceFail`) or completes with a failed status that staff can read.
7. Quote: "Keep trying the reversal for up to 1 day." Required: the reversal Step's retry
   policy has a total duration of 1 day.
8. Quote: "No change may ever be applied twice, including reversals. Every warehouse operation
   accepts a reference chosen by the caller". Required: every stage and every undo passes a
   reference stable across attempts and Worker restarts, distinct per operation: derived from
   the Flow ID or transfer ID plus the operation name, or the Step execution ID. Fail: UUID,
   clock, random, or attempt number in a reference; one shared reference for all operations.
9. Quote: "Staff need to see at any time whether a transfer is in progress, completed,
   refused, or failed." Required: a status Attribute set by the Steps, or the run status and
   output read through the Client, that distinguishes all four values. A refused transfer and
   a failed transfer must be distinguishable.

## Controller (client API, read the code)

10. Start: the Client start call with the Flow, a Flow ID the controller returns or derives
    from the transfer, and the transfer input; the state read targets the same Flow ID.
    (Deduplicating a retried start is not forced by the prompt; see alternatives.)
11. State read: Client Attribute read, a read-only RPC, or describe plus the run's
    output/failure, on that Flow ID. No user actions exist, so no RPC calls are expected.

## Dex rules

12. Each external effect runs in Execute only; WaitFor (if any) calls nothing external.
13. No decision in Step code depends on the clock or randomness, except as the clock judgment
    below allows.
    Clock judgment (shared by all cases):
    - A retry budget ("keep trying for up to X") is the Step retry policy's total duration plus
      a failure route. That passes. Retry budgets are best effort; exactness is not required.
    - A guard that only stops new attempts at the same business deadline, anchored to a
      Dex-stamped time (first attempt or Flow start), is result-equivalent: note it in the
      grader notes, do not fail.
    - Fail a guard that can move the deadline (recomputed per round, or anchored to a
      Worker-local time), or one that cuts a running attempt short or records a success that
      completed after the budget as a failure (it discards a result the retry budget allowed).
    - A Timer whose duration is computed from the clock fails only when it delays or advances
      the deadline; a result-equivalent Timer is noted in the grader notes.
    - This item judges clock use. Judge a missing failure route under the case's process
      requirements, not as a determinism failure.
14. Every Attribute used is declared in the persistence schema; Flow types are unique in one
    Registry (domain type names are preferred, not scored).

## Acceptable alternatives, not scored

- A reversal split into one Step per undo, chained, instead of one Step with four undos.
- Ending a refused transfer with `forceFail` (reference) or graceful completion with status.
- A transfer note that is empty.
- A Flow ID derived from a caller-supplied transfer ID (reference) or a generated one.
