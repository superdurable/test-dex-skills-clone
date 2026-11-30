# C8 parking revenue sync: rubric (grader only)

Reference: `origin/main` `e3a1fd3935990a0c96524c4b97ec7bd752f61359`, adapted from
`examples/*/patterns/cron` and `examples/*/patterns/intervention` (manual recovery), with
`docs/content/design-patterns/durable-timer/cron.mdx` and
`docs/content/design-patterns/failure-handling/manual-recovery.mdx`. See `reference/SOURCES.md`.

Score each item pass or fail with a file and line as evidence. Grade the business behavior
and the Dex rules, not resemblance to the reference.

## Schedule (cron)

1. Quote: "One sync agreement covers a fixed number of exports, given when it starts (for
   example 360), with one export every 6 hours counted from the start."
   Required: one long-running Flow per agreement. A schedule Step waits for a durable 6-hour
   Timer in WaitFor. The export count comes from the start input, is validated as positive, and
   bounds the schedule. Fail: an external scheduler that starts one Flow per export, an
   in-process sleep, or an unbounded schedule.
2. Quote: "An export can take up to 2 hours, but a slow export must never shift the 6-hour
   rhythm of the later ones."
   Required: when the Timer fires, one decision starts the export Step and the next schedule
   wait together (`GoToMany(Export(n), WaitForSchedule(n+1))`). Fail: the export Step moves to
   the next wait only after it finishes (the rhythm drifts by the export time).
   The requirement is no drift from the export time. A relative 6-hour Timer started by each
   wait (the reference) passes; the small Dex scheduling delay between a Timer firing and the
   next wait starting is an accepted simplification, and drift compensation is not required.
   An anchored schedule that computes each wait from a target time also passes.
3. Quote: "An operator can ask for the next export to happen right now ... or to skip the next
   export ... Either one counts as that export, and the 6-hour rhythm restarts from that moment."
   Required: two RPCs that publish to a run-now Channel and a skip Channel; the schedule wait is
   `AnyOf(Timer(6h), RunNow.ForOne(), Skip.ForOne())`. Run-now behaves like the Timer firing;
   skip counts the occurrence without exporting and starts the next wait. Fail: RPCs that set an
   Attribute that the wait never sees, or an RPC that calls the ledger directly.
4. Quote: "The agreement ends after its last export, once every failed export has been booked or
   skipped."
   Required: the final occurrence starts no next wait, and the run completes after its last
   export (or after a skipped last occurrence), but not while a failed export still waits for
   the operator. Reference: the last export returns `GracefulComplete`, which completes the Flow
   only after every other branch, including pending operator waits, has ended. An explicit count
   of open exports also passes. Fail: `ForceComplete` on the last export (it cancels pending
   operator waits).

## Exactly-once booking

5. Quote: "The ledger accepts a reference chosen by the caller and treats repeated bookings with
   the same reference as one. Each export must be booked exactly once."
   Required: the booking call is in the export Step's Execute with a reference derived from the
   Flow ID and the export number (stable across retries, operator retries, and Worker
   restarts). Fail: a random value, clock, or attempt number in the reference.

## Manual recovery

6. Quote: "When the ledger still rejects an export after 3 tries, the on-call operator must see
   which export failed and why."
   Required: the export Step has an Execute retry policy with 3 maximum attempts and an
   `ExecuteFailure` route to an operator-wait Step for that export. The route records the export
   number and the failure reason (from the recovery error) in an Attribute or AttributeMap the
   operator can read. The third try must be reachable for an export that runs up to 2 hours
   before the ledger rejects it: the retry total duration is set explicitly to cover three
   attempts plus backoff (the default total duration can end retries after two slow attempts).
   Fail: unlimited retries, a failure that fails the whole agreement, a retry total duration
   left at its default or shorter than three slow attempts, or a catch that swallows the error
   and marks the export booked.
   Time budget: the ledger booking call runs up to 2 hours without heartbeats (Quote: "One
   booking call to the ledger answers within 2 hours."). The export Step sets a heartbeat
   timeout that covers the call (longer than 2 hours), or heartbeats during the call (a
   background heartbeat while the call runs passes). It also sets an explicit method timeout
   longer than 2 hours: the default method timeout (2 hours) leaves no room for an export that
   takes the full 2 hours. The Step's method or heartbeat timeout bounds the attempt; pass
   cancellation (Go `ctx`, TypeScript `AbortSignal`, Python async cancellation, or the SDK
   equivalent) to calls that support it. A per-call timeout is not required. For a call that
   cannot observe cancellation (for example blocking I/O in Java, Rust, or synchronous
   Python), a client timeout is recommended, not scored; note its absence in the grader notes.
   Fail: the default heartbeat timeout with a silent booking call (it fails a healthy export
   and retries it); the default method timeout or a shorter explicit one.
   Extended 2026-11-27: provided mock services document the call's duration. C8 scores from
   rounds before 2026-11-27 are not comparable on item 6.
7. Quote: "After fixing the problem, the operator either retries that export or skips it"
   Required: the operator-wait Step waits `AnyOf(retry, skip)`. Retry moves back to the export
   Step for the same export number (same reference); skip records the export as skipped and
   ends that branch. Fail: retry or skip that ends the whole agreement.
8. Quote: "and decides each failed export separately. Later exports go on as usual in the
   meantime."
   Required: the retry and skip messages are addressed to one export: a ChannelMap keyed by
   export number (or one Channel per export key), and the RPCs take the export number. The
   schedule branch keeps running while an operator wait is pending. At most one decision is
   accepted per failed export: the decision RPC checks that the export waits for a decision
   and claims it in the same commit, under a lock on that export's entry (reference: an exact
   AttributeMap instance lock and load passed at invocation), or an equivalent mechanism with
   the same guarantee. Fail: one unkeyed retry Channel that any waiting export can consume (a
   retry for export 12 can release export 15), or decision RPCs that publish without a check
   or check only an unlocked snapshot, so a retry and a skip sent together can both be accepted
   and the leftover message decides that export's next failure.
9. Quote: "Operators need to see how many exports are done and which failed exports wait for
   their decision."
   Required: Attributes (or a read-only RPC over them) for the done count and the set of
   export numbers waiting for a decision with their reasons. The count is updated with an
   Execute lock when several Steps write it.

## Controller (client API, read the code)

10. Start with the export count and a Flow ID derived from the agreement; invoke run-now, skip,
    retry-export(n), and skip-export(n) through the Client RPC call; read the state through the
    Client Attribute read or a read-only RPC.

## Dex rules

11. No WaitFor mutates or polls an external system (a single read-only, idempotent call is
    allowed). The interval's production default equals the business duration of 6 hours;
    tests may override that configuration or skip Timers through the Client. A production
    value that is shorter or longer fails.
12. Every Attribute, Channel, and ChannelMap is declared in the persistence schema; Flow types
    are unique in one Registry (domain type names are preferred, not scored).

## Acceptable alternatives, not scored

- Recording each export's amount or booking ID.
- Starting the next wait from a separate Step instead of the same decision, if it starts at the
  same commit as the export.
- Accepting run-now or skip-next after the last scheduled export has started (the prompt does
  not define these actions then).
