# C4 budget revision: rubric (grader only)

Reference: `origin/main` `06defb7614a3077912885de13c0c022e95102f9c`, adapted from
`examples/*/patterns/critical-section` (Rust: `control_patterns/critical_section`) and
`docs/content/design-patterns/critical-section.mdx`. See `reference/SOURCES.md`.

Score each item pass or fail with a file and line as evidence. Objective checks are compile
or typecheck plus `dexcli visualize`; verify the controller by reading its client calls.

## Process

1. Quote: "the checks of all departments run at the same time". Required: one decision starts
   one branch per adjustment (`goToMany` over the list), each running a check Step. Fail: a
   loop that checks adjustments one after another, or one Step that checks all.
2. Quote: "two adjustments may never be between opening a draft and saving it at the same
   time." Required: mutual exclusion that spans the three stage Steps. Reference: a token
   Channel; exactly one token published once before or in the Step that starts the branches;
   a handoff Step waits for it with `ForOne`; the last Step of the section publishes it back.
   Fail: an Attribute lock (`ExecuteLockAttributes` or RPC locks), which covers one method and
   not the span; a check-and-set flag in an Attribute that another branch polls; more than one
   token.
3. Quote: "Each stage is retried on its own if it fails; a failed save is retried without
   computing again." Required: open, compute, and save are separate Steps, each with its own
   Execute retry (maximum 2 attempts). Fail: one Execute that does all three.
4. Quote: "After 2 failed attempts at any stage, the adjustment is recorded as failed." and
   "A failed or withdrawn adjustment must never hold up the other adjustments."
   Required: every Step inside the section (including the handoff if it can fail) routes retry
   exhaustion with `ExecuteFailure` proceed-to a release Step that records "failed" and publishes
   the token back. Fail: any section Step without that route (an exhausted retry would keep the
   token forever).
5. Quote: "the spreadsheet service may report that the adjustment is obsolete. Then it is
   recorded as withdrawn and nothing is saved." Required: the compute Step records "withdrawn"
   and publishes the token in the same Execute, then ends its branch (`deadEnd`), skipping save.
6. Quote: "an adjustment is applied as soon as its check passes. The order between departments
   does not matter." Required: the handoff takes the token after the check, with no fixed order
   (no chain from one department to the next).
7. Quote: "the round ends with a report that lists each department's outcome and when its
   adjustment started and finished being applied." Required: a join that waits for one record
   per adjustment (a Channel `ForN(count)` as in the reference, or a Join `forAllBranches`), then
   completes the run with every record. Start time is taken when the section starts (compute
   Step), finish time when the section is left.
8. Quote: "Finance staff need to read that report." Required: the report is the run's
   completion output or an Attribute, readable through the Client.
9. The handoff Step does no protected work: it only moves to the open Step (or the open Step
   itself is the first protected Step after a `ForOne` handoff). Pass when no external call
   happens in the WaitFor and the token is not released anywhere except the section exits.

## Controller (client API, read the code)

10. Start: the Client start call with the adjustment list as input and a Flow ID per round
    (for example derived from the quarter and region).
11. Read: wait for the run to finish (`waitForFlow` or equivalent) and read the typed output,
    or read the report Attribute. No RPC calls are expected; the prompt has no user action
    after the start.

## Dex rules

12. Determinism: no WaitFor mutates or polls an external system (a single read-only,
    idempotent call is allowed); branch decisions depend only on inputs
    and service results.
13. Channels and Attributes are declared in the persistence schema; the token Channel carries
    only the token.
14. No Step inside the section is canceled by design (no `withCancelingSiblingSteps` or stop
    path that cancels a section Step).

## Time budget (added 2026-11-27)

15. Long-running Steps set a time budget. Quotes: "One call to the approval service answers
    within 4 hours." and "One compute call to the spreadsheet service answers within 5 minutes."
    Required: the check Step, whose approval call runs 1 to 4 hours without heartbeats (the
    provided service), sets a heartbeat timeout that covers the call (longer than 4 hours), or
    heartbeats during the call (a background heartbeat while the call runs passes). It also
    sets an explicit method timeout longer than 4 hours: the default method timeout (2 hours)
    is shorter than the call. The compute Step, whose call runs up to 5 minutes without
    heartbeats, sets a heartbeat timeout longer than 5 minutes, or heartbeats during the call.
    The default method timeout (2 hours) covers the compute call; an explicit method timeout,
    if set, is longer than 5 minutes. The lines are the one-call bounds the prompt states.
    The retry budget is bounded: the default retry policy (4-hour total duration) passes, and
    explicit maximum attempts (item 3 asks for 2 per stage) or a total duration pass too. The
    Step's method or heartbeat timeout bounds the attempt; pass cancellation (Go `ctx`,
    TypeScript `AbortSignal`, Python async cancellation, or the SDK equivalent) to calls that
    support it. A per-call timeout is not required. For a call that cannot observe
    cancellation (for example blocking I/O in Java, Rust, or synchronous Python), a client
    timeout is recommended, not scored; note its absence in the grader notes.
    Fail: the default heartbeat timeout with a silent check or compute call (it fails a healthy
    call and retries it); the default method timeout on the check Step; an explicit method
    timeout shorter than the documented call on either Step; a retry policy explicitly set to
    never give up.
    Added 2026-11-27: provided mock services document the call's duration. C4 scores from
    rounds before 2026-11-27 have no item 15.

## Acceptable alternatives, not scored

- A separate token-publishing Step before the fork, instead of publishing in the fork Step.
- A combined handoff and open Step, when its WaitFor waits for the token and its Execute does
  the open call with the failure route to the release Step.
- Recording outcomes in an Attribute or AttributeMap instead of a Channel (only if the join is
  still correct).
- The design pattern's 1-second retry interval or any interval.
