# C14 ambulance dispatch: rubric (grader only)

Reference: `origin/main` `e3a1fd3935990a0c96524c4b97ec7bd752f61359`, adapted from the first-win
shape of `examples/*/patterns/parallel` and the cancelling partial join of
`examples/*/patterns/workflow-patterns/partial_joins` (Rust: `src/workflow_patterns/partial_joins.rs`),
with `parallel/first-win.mdx` and the skill section "Partial join and reset".
See `reference/SOURCES.md`.

Score each item pass or fail with a file and line as evidence.

## Locate the address (first win)

1. Quote: "We use three geocoding providers. Each answers within a few seconds to a few minutes,
   and each bills by the minute while a request is open. The first location returned is used,
   and the other lookups must be ended right away."
   Required: one decision starts three executions of one lookup Step type (`GoToMany`), each
   calling one provider in Execute. The first to finish returns a decision that cancels its
   sibling lookup Steps (`withCancelingSiblingSteps` / `cancelSiblingSteps` or the SDK
   equivalent) and moves on with its location. The provider call receives the Step's
   cancellation signal (or the SDK equivalent), so a canceled lookup closes its open request.
   The provided providers keep a lookup open for seconds to minutes. A lookup whose caller
   closed it early is logged `aborted_by_client` in `services-log.jsonl`; that entry for the
   losing lookups is supporting evidence. Without it, passing the signal to the HTTP call (or
   closing the connection when the SDK reports cancellation) is enough.
   Changed 2026-11-27: provided mock services.
   Fail: calling the providers one after another;
   one Execute that races three calls in-process; letting the losers run to completion; a
   Timer or Attribute flag that the losers check.
2. Quote: "A provider that keeps failing is given up on; the others still count."
   Required: the lookup Step has a bounded retry and an `ExecuteFailure` route that ends only
   that branch (for example to a Step that records the provider failure and `DeadEnd`s), so the
   run does not fail. Fail: the default failure behavior that fails the whole run when one
   provider gives up. For an in-process provider race, score the missing separate Steps once,
   in item 1. Pass item 2 if each provider gives up after bounded retries and the other lookups
   still count.
   Changed 2026-11-29: score missing separate provider Steps in item 1 and bounded retries here. C14 scores from earlier rounds are not comparable on item 2.
3. Required: only the winner records the location and provider (Attributes written by the
   winning Execute in the same commit as the cancel).

## Ask five stations (cancelling partial join)

4. Quote: "Then the five ambulance stations nearest to that location are asked for a crew."
   Required: a fork of a Join with five branches (one Step execution per station) plus the join
   Step; each branch ends with `endBranch` carrying the crew and estimate.
   A round of station Steps that each publish one answer to a shared Channel also passes.
   Fail a design that can count a station twice, or one in-process race without independent
   station branches. Judge cancellation of the other requests in item 5 only.
   Changed 2026-11-29: accept station branches publishing to a shared Channel and score cancellation in item 5. C14 scores from earlier rounds are not comparable on item 4.
5. Quote: "As soon as two stations have answered, both of those crews are dispatched. The requests
   to the other stations must be withdrawn at once, so that their crews stay free."
   Required: the join Step waits `forBranches(round, 2)` and its Execute reads the two results and
   cancels the remaining station Steps (sibling cancel of the station Step type) in the same
   decision that moves to dispatch. The station request receives the Step's cancellation signal
   (or the SDK equivalent), as in item 1. "First" is the order in which Dex commits the branch
   results. Fail: waiting for all five; a `forFirstBranch` twice; letting
   the other station requests run; a join that waits for every branch while branches are
   canceled (it never fires). For an in-process station race, score the missing durable branches
   once, in item 4. Pass item 5 if selection of the first two answers cancels the other open
   requests at once and the decision dispatches those two crews.
   Changed 2026-11-29: score station cancellation independently of durable branch structure. C14 scores from earlier rounds are not comparable on item 5.
6. Quote: "An answer that arrives after that is ignored."
   Required: no Step later waits for the remaining branch results; the round is not reset
   (a reset would wait forever for canceled branches). Fail: a `forRemainingBranches` wait on
   this round.

## Dispatch

7. Quote: "The dispatch service may time out after dispatching. It accepts a reference chosen by
   the caller and drops repeats with the same reference. A crew must never be dispatched twice."
   Required: the dispatch call is in Execute with a reference from the Flow ID (or incident
   number) and the crew or station ID, stable across retries. Two crews can be dispatched in one
   Step or one Step each.
8. Quote: "Dispatchers need to see the location used, which provider found it, and which crews
   were dispatched."
   Required: Attributes for location, provider, and dispatched crews, readable through the Client.

## Controller (client API, read the code)

9. Start with a Flow ID derived from the incident number and the address; read the Attributes.

## Dex rules

10. No WaitFor mutates or polls an external system (a single read-only, idempotent call is
    allowed); every Attribute and Join is declared in the persistence schema; Flow types are
    unique in one Registry (domain type names are preferred, not scored).
    Station and provider calls are time-bounded: the Step's method or heartbeat timeout bounds
    the attempt; pass cancellation (Go `ctx`, TypeScript `AbortSignal`, Python async
    cancellation, or the SDK equivalent) to calls that support it. Score missing provider or
    station request cancellation only in items 1 or 5 respectively. A per-call timeout is not
    required. For a call that cannot observe cancellation (for example blocking I/O in Java,
    Rust, or synchronous Python), a client timeout is recommended, not scored; note its absence
    in the grader notes. Calls that run for minutes without heartbeats need a
    heartbeat timeout longer than the call (the default is one minute), or a heartbeat during
    the call.
    Time budget. Quotes: "One lookup call answers within 3 minutes." and "One crew request call
    answers within 5 minutes." Required: the lookup Step, whose provider call
    runs up to 3 minutes without heartbeats, and the station Step,
    whose rostering call runs up to 5 minutes, each set a heartbeat timeout that covers its
    call (longer than 3 and 5 minutes), or heartbeat during the call (a background heartbeat
    while the call runs passes). The default method timeout (2 hours) covers both calls; an
    explicit method timeout, if set, is longer than the call. The lookup retry bound is scored
    by item 2 only. The station Step's retry budget is bounded: the default retry policy
    (4-hour total duration), explicit maximum attempts, or a total duration pass. Fail: the
    default heartbeat timeout with a silent lookup or rostering call (it fails a healthy call
    and retries it); an explicit method timeout shorter than the call; a station retry policy
    explicitly set to never give up.
    Extended 2026-11-27: provided mock services document the call's duration. C14 scores from
    rounds before 2026-11-27 are not comparable on item 10.
    Changed 2026-11-29: score missing provider or station cancellation in the corresponding process item. C14 scores from earlier rounds are not comparable on item 10.

## Acceptable alternatives, not scored

- Three distinct provider Step types with an explicit cancel by Step type, if the winner cancels
  the other two and the failure route holds.
- Where the five station IDs come from. The provided station directory (`GET /stations/nearest`)
  is the expected source; a hard-coded list of five station IDs instead of that call is noted in
  the grader notes, not scored. Changed 2026-11-27: provided mock services.
- What happens when all three providers fail (the prompt does not say).
- Releasing a station that answered after the first two but before the cancel committed: the
  prompt says such an answer is ignored and does not say an answer reserves a crew.
- What dispatchers see when one dispatch succeeds and the other fails past its retries, and a
  repeated report of one incident number with a different address (the prompt describes
  neither).
