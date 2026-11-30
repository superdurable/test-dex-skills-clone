# C13 archive digitization: rubric (grader only)

Reference: `origin/main` `e3a1fd3935990a0c96524c4b97ec7bd752f61359`, adapted from
`examples/*/patterns/interruptible` and the static shape of `examples/*/patterns/parallel`,
with `interruptible.mdx` and `parallel/static.mdx`. See `reference/SOURCES.md`.

Score each item pass or fail with a file and line as evidence.

## Two independent kinds of work (static parallel)

1. Quote: "Two kinds of work cover every collection, each going from the first box to the last:
   text recognition through an OCR service, and image clean-up through a color correction
   service. Both start when the digitization starts, and neither kind may wait for the other."
   Required: the first Step returns one decision with two independent movements, one per kind,
   each with its own input. Each kind then advances on its own, and its progress, idempotency
   references, and stop boundary are kept apart by kind. Two distinct Step types
   (`GoToMany(RecognizeTextBox(0), CleanUpImagesBox(0))`, the reference) is one way; one Step
   type with a kind input, executed twice at once, is another. Fail: one Step that does both
   kinds per box, or one kind started after the other finishes.
2. Required: each kind processes its boxes in order, one box per Step execution, and moves to
   itself with the next box number. Fail: one Execute that runs all 2,000 boxes in a loop (a
   stop request then cannot end it between boxes, and a restart redoes boxes).

## Pause and stop (interruptible)

3. Quote: "Each service requires a 1-minute pause between two boxes from the same customer."
   Required: the pause is a durable Timer in the WaitFor of the next box's execution (or an
   equivalent durable wait). Fail: a sleep in Execute for the pause.
   Graded within one digitization: the prompt does not describe two digitizations running at
   once. Coordinating the pause across collections is acceptable but not required.
4. Quote: "An archivist can stop a digitization at any time, for example when a service's monthly
   quota runs out."
   Required: a stop RPC that records the request durably (reference: sets a `stop-requested`
   Attribute; a Channel each kind reads also passes). Fail: Client `StopFlow` or an RPC that
   cancels running Steps (it would cut a box in half).
5. Quote: "Each kind then finishes the box it is working on, because a half-processed box is
   unusable, and does not start another one."
   Required: the running Execute is never canceled. Before starting the next box, each kind
   checks the stop request and, if set, records "stopped early" and ends its branch
   (`GracefulComplete` or `DeadEnd`). Fail: canceling Steps by type, or checking the request only
   after the next box started.
   The check happens when the next box's Execute starts, before the service call. A stop that
   commits after that Execute was handed to a Worker may let that one box run; this boundary is
   acceptable. A stronger boundary (for example a short admission Step that shares a lock with
   the stop RPC) also passes but is not required.
6. Quote: "The digitization ends when both kinds have finished all boxes or stopped."
   Required: the run completes only after both branches have ended (for example both return
   `GracefulComplete`, which waits for the other running Step, or a join of the two). Fail: the
   first kind that ends completes the run with `ForceComplete` and cancels the other mid-box.
7. Quote: "A restart of our servers must never process a finished box again."
   Required: the box number advances through Step input or Attributes committed with each box;
   the service calls take a reference from the Flow ID, the kind, and the box number. A box
   whose call succeeded but whose result Dex did not commit runs again with the same reference,
   so the provided service deduplicates on it (the request log shows such a repeat as
   `duplicate`).
   Changed 2026-11-27: provided mock services (was: a fake without deduplication passes).

## Visibility

8. Quote: "Archivists need to see, for each kind, how many boxes are done and whether it stopped
   early."
   Required: per-kind Attributes (done count, stopped flag) written by that kind's Step, readable
   through the Client. Each kind writes only its own Attributes, so the two never contend.

## Controller (client API, read the code)

9. Start with the collection and box count; invoke the stop RPC; read both kinds' progress.

## Dex rules

10. No WaitFor mutates or polls an external system (a single read-only, idempotent call is
    allowed); every Attribute is declared in the persistence schema; Flow types are unique in
    one Registry (domain type names are preferred, not scored).

## Time budget (added 2026-11-26)

11. Long-running Steps set a time budget. Quote: "A box takes 5 to 20 minutes for either kind."
    Required: the box Steps, whose service calls run 5 to 20 minutes without heartbeats, set a
    heartbeat timeout that covers the call (longer than 20 minutes), or heartbeat during the
    call (a background heartbeat while the call runs passes). The default method timeout
    (2 hours) covers the call; an explicit method timeout, if set, is longer than 20 minutes.
    The retry budget is bounded: the default retry policy (4-hour total duration) passes, and
    explicit maximum attempts or a total duration pass too. The Step's method or heartbeat
    timeout bounds the attempt; pass cancellation (Go `ctx`, TypeScript `AbortSignal`, Python
    async cancellation, or the SDK equivalent) to calls that support it. A per-call timeout is
    not required. For a call that cannot observe cancellation (for example blocking I/O in
    Java, Rust, or synchronous Python), a client timeout is recommended, not scored; note its
    absence in the grader notes.
    Fail: the default heartbeat timeout with silent multi-minute calls (it fails a healthy box
    and retries it); an unlimited retry policy; or an Execute failure route that re-enters the
    same Step directly or through other Steps, such as a Timer Step, without a durable limit.
    A durable limit passes: a round counter in an Attribute or Step input, a Flow timeout, or
    a deadline Timer. C13 scores from rounds before 2026-11-26 have no item 11.
    Changed 2026-11-29: require a durable retry limit across Step re-entry. C13 scores from earlier rounds are not comparable on item 11.

## Acceptable alternatives, not scored

- A Channel-based stop request that both kinds check without blocking.
- Different pause handling when the stop arrives during the pause (finishing the pause first is fine).
