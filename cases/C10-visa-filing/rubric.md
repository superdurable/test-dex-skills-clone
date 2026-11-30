# C10 visa filing: rubric (grader only)

Reference: `origin/main` `e3a1fd3935990a0c96524c4b97ec7bd752f61359`, adapted from
`examples/*/patterns/polling`, `examples/*/patterns/recovery` (Execute failure recovery),
`examples/*/patterns/timeout` (graceful timeout), and `examples/*/primitives/stream`, with
their pages under `docs/content/design-patterns/`. See `reference/SOURCES.md`.

Score each item pass or fail with a file and line as evidence.

## Submission

1. Quote: "The portal accepts a reference chosen by us and treats repeats with the same reference
   as one submission. If the portal still refuses the submission after 5 tries, the application
   is recorded as \"submission failed\" and our staff are notified."
   Required: the submit call is in an Execute with a reference derived from the Flow ID or
   application number; a retry policy of 5 maximum attempts; an `ExecuteFailure` route to a
   recovery Step that records `submission failed` and notifies staff through the provided
   notification service. The recovery Step is safe to repeat. Fail: a catch that hides the
   error, or no route (the run just fails with no business status).
   Changed 2026-11-27: provided mock services.

## Status check (polling)

2. Quote: "The portal sends no notice when the check changes; it only answers status lookups"
   Required: one of the two Polling shapes. (a) Polling with long-running Step heartbeat: a
   polling Step's Execute calls the status lookup, sleeps a fixed interval, and calls again
   inside the same method call, either until a terminal status or until the status changes,
   then a short Step commits the change and returns to polling (the reference). (b) Polling
   with WaitFor Timer: a Step waits on a Timer for the interval, its Execute makes one status
   lookup, commits a change if there is one, and goes to itself (or to a commit Step that
   returns to it); the loop is bounded by a round limit, the 14-day Flow timeout, or the
   3-day watchdog of item 4. In both shapes "not ready" is preferably a normal branch.
   Time bound of each status call, in both shapes: the Step's method or heartbeat timeout
   bounds the attempt; pass cancellation (Go `ctx`, TypeScript `AbortSignal`, Python async
   cancellation, or the SDK equivalent) to calls that support it. In the WaitFor Timer shape,
   the Execute method timeout (explicit or default) is that bound, and a per-call timeout is
   not required. For a call that cannot observe cancellation (for example blocking I/O in
   Java, Rust, or synchronous Python), a client timeout is recommended, not scored; note its
   absence in the grader notes.
   Using retries as the loop (returning "not ready" as an error so the retry policy, backoff,
   or RetryAfter does the repeating) is not an automatic fail. It fails only when the retry
   budget can end polling before the check can finish (for example the default 4-hour total
   duration), so the application fails instead of reaching a check result or `check overdue`.
   Fail: polling the portal from WaitFor; a callback or webhook that the prompt says does not
   exist.
3. Required (time budget of each round): in the heartbeat shape, the loop records a heartbeat
   or writes a Dex Stream message each round, and the longest gap between heartbeats, the
   interval plus the slowest healthy status call, stays below the heartbeat timeout the Step
   uses with a margin; the loop resumes from the last
   heartbeat value (the last reported status), which reduces repeated Stream messages, and a
   possible repeat after a retry is accepted. In the WaitFor Timer shape, no heartbeat is
   needed; the one lookup fits inside the Execute method timeout, and a change is detected
   against the committed status. The bound of the call itself is scored in item 2 only.
   Fail: a multi-day heartbeat loop with neither a heartbeat nor a Dex Stream write each round;
   an interval that leaves no margin below the heartbeat timeout.
4. Quote: "If the check has not finished within 3 days, the application is recorded as \"check
   overdue\" and staff are notified."
   Required: a durable 3-day bound from submission that holds across polling method calls,
   and a Step that records `check overdue` and notifies staff when it is reached. Either of
   these passes:
   - a deadline watchdog: a Step started with the polling Step that waits
     `AnyOf(Timer(3 days), check-finished Channel)` and, under a lock shared with the Step
     that records the result, records `check overdue` only while the check is still open
     (the reference);
   - an equivalent separate durable deadline, such as a durable 3-day Timer Condition, that
     fires at 3 days and cannot record `check overdue` for a check whose result is committed.
   Fail: Execute method timeout and retry total duration alone as the 3-day bound (a retry
   attempt that starts late can run past 3 days, and a running attempt is never cut short);
   3-day Step options on a polling Step that is re-entered after each status change or
   each Timer round (each re-entry restarts the bound), a deadline from the Worker clock
   carried in the input, or a large attempt count or round limit used as the time bound (it
   bounds the number of checks, not elapsed time).
5. Quote: "A refused check is recorded as refused."
   Required: a refused status ends the wait with a refused outcome (status Attribute and a
   closing decision), not with a retry.

## Live status

6. Quote: "A traveler watching the application screen sees the current check status and sees it
   update when it changes, without reloading; intermediate statuses that pass quickly need not be
   shown. Anyone opening the screen later sees the current status."
   Required: every observed status change (received and in review included, not only approved
   or refused) is committed to a status Attribute. The controller waits for a change, either
   with an Attribute match (`waitForAttributeMatch` or the SDK equivalent) or with a Stream read
   with a resume token (`readStream` or the SDK equivalent), and reads the current Attribute
   value for a fresh screen. Both mechanisms pass equally; a Stream is not required. A watcher
   that skips an intermediate status passes. With a Stream, an occasional repeated message after
   a retry, when the checkpoint was lost, is accepted.
   Fail: a controller that re-reads the status at a fixed interval to detect a change, or the
   Stream as the only record of the status, including the only record of intermediate statuses.

## Pickup and the 14-day deadline (graceful timeout)

7. Quote: "After approval, the traveler picks a passport pickup slot."
   Required: an RPC publishes the chosen slot to a Channel; a Step waits for it and completes
   the application.
8. Quote: "By law, every application must be finished within 14 days of its start. If anything
   is still going at that moment, including the security check, the application is closed as
   \"expired\", the consulate case is withdrawn through the portal, and the traveler is notified."
   Required: the controller starts the Flow with a 14-day Flow timeout and the handler timeout
   policy; the Flow implements the timeout handler, which records `expired`, withdraws the case
   (idempotently, skipping when no case number exists yet), and notifies the traveler.
   Withdrawing only when a case number is recorded is accepted, and the withdrawal through the
   portal need not complete instantly.
   Fail: only a Timer in the pickup wait (it does not cover a running status check or the
   submission), a separate Flow or job that enforces the deadline, or a deadline computed inside
   the polling loop.

## Controller (client API, read the code)

9. Start with a Flow ID derived from the application number and the 14-day timeout; invoke the
   pickup RPC; read the status Attribute; wait for a status change (an Attribute match, or a
   Stream read with a resume token). The choice of change mechanism is scored in item 6 only;
   check the rest of this item as written.

## Dex rules

10. No WaitFor mutates or polls an external system; a single read-only, idempotent call is
    allowed, and the WaitFor Timer shape makes its lookup in Execute.
    A locked RPC can be refused under contention: at once on Dex releases without RPC lock
    waiting, and after the lock wait (default 30 s) or when 64 RPCs already wait on the key on
    later releases. Pass only when the refused caller recovers as the quote requires: a
    durable retry (a Step retry, or a controller retry of an idempotent RPC), or a 'try again'
    answer where the quote allows one. Fail when a Step holds the lock across an external
    call, its retries, or a polling wait, and the refused RPC's caller neither retries nor
    is allowed to be refused.
    A lock shared only among Steps may cover the call; if it delays the 3-day watchdog,
    score that in item 4 only.
    Changed 2026-11-29: judge shared Step and RPC locks by caller recovery across Dex releases. C10 scores from earlier rounds are not comparable on item 10.
11. Every Attribute, Channel, and Stream is declared in the persistence schema; Flow types are
    unique in one Registry (domain type names are preferred, not scored).

## Acceptable alternatives, not scored

- A pickup wait with its own reminder or deadline.
- Polling interval and heartbeat values, as long as item 3 holds.
- Recording the case number in an Attribute.
