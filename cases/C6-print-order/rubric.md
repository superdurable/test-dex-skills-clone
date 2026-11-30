# C6 print order: rubric (grader only)

Reference: `origin/main` `06defb7614a3077912885de13c0c022e95102f9c`, adapted from the
Await Parallel Steps example (`AwaitParallelStepsFlow` in `examples/*/patterns/parallel`) and
`docs/content/design-patterns/parallel/await.mdx`. Parallel child Flows
(`patterns/parallel-subflows`) are an acceptable alternative. See `reference/SOURCES.md`.

Score each item pass or fail with a file and line as evidence. Objective checks are compile
or typecheck plus `dexcli visualize`; verify the controller by reading its client calls.

## Process

1. Quotes: "all photos of an order are rendered at the same time." and "Trying one photo again
   must never render the order's other photos again, and one slow or failing photo must not
   hold up the others." Required: one decision starts one render branch per photo, sized by the
   input (`goToMany` from a Join `fork`, or one child Flow per photo), so each photo retries on
   its own. Fail: a loop over photos in one Execute, a sequential chain, or an in-process thread
   pool or `Promise.all` inside one Step (a retry of that Step renders every photo again).
2. Quote: "An order is ready only when every one of its photos is rendered." Required: a waiting
   Step that waits for all branches of this order: Join `forAllBranches(round)` in the reference;
   a Channel `ForN(photoCount)`; or waiting for every child Flow. Fail: completing on the first
   branch, or a branch that completes the whole run.
3. Quote: "produce a packing summary with the number of photos and each photo's render result,
   and finish the order with it." Required: the waiting Step's Execute builds the summary from
   the branch results and completes the run with it (or writes it to an Attribute and completes).
4. Quote: "Each photo's render result appears in the packing summary exactly once." Required:
   each branch reports its result once, as it ends (Join `endBranch`, or a publish in the same
   Execute that ends the branch). A render retry does not add a second result (Dex saves a
   method's publications only with its result). Fail: results appended to an Attribute by
   concurrent branches with read-modify-write and no lock, or a counter that a retry can bump
   twice.
5. Quotes: "which takes a few minutes per photo." and "A render sometimes fails and is tried
   again, for up to an hour." Required: the render call runs in the branch Step's Execute (not
   WaitFor), with a retry policy that keeps trying for about an hour (or the default); no Execute
   timeout shorter than a few minutes.
   Time budget: the render call runs up to 5 minutes without heartbeats (Quote: "One render
   call answers within 5 minutes."). The render Step sets a heartbeat timeout that covers the
   call (longer than 5 minutes), or heartbeats during the call (a background heartbeat while the
   call runs passes). The default method timeout (2 hours) covers the call; an explicit method
   timeout, if set, is longer than 5 minutes. The retry budget is bounded: about an hour, or
   the default retry policy (4-hour total duration), passes. The Step's method or heartbeat
   timeout bounds the attempt; pass cancellation (Go `ctx`, TypeScript `AbortSignal`, Python
   async cancellation, or the SDK equivalent) to calls that support it. A per-call timeout is
   not required. For a call that cannot observe cancellation (for example blocking I/O in
   Java, Rust, or synchronous Python), a client timeout is recommended, not scored; note its
   absence in the grader notes.
   Fail: the default heartbeat timeout with a silent render call (it fails a healthy render and
   retries it); an explicit method timeout shorter than 5 minutes; a retry policy explicitly
   set to never give up.
   Extended 2026-11-27: provided mock services document the call's duration. C6 scores from
   rounds before 2026-11-27 are not comparable on item 5.
6. Quote: "Shop staff need to read whether an order is still rendering or ready, and its packing
   summary once it is ready." Required: status via the run status (describe) or a status
   Attribute, and the summary via the run output or an Attribute.

## Controller (client API, read the code)

7. Start: the Client start call with the order (photo list) as input and a Flow ID derived from
   the order number.
8. Read: describe the run (or read a status Attribute) for "rendering or ready", and read the
   output with the Client's wait-for-result call (or an Attribute read). No RPC calls are
   expected; the prompt has no user action after the start.

## Dex rules

9. Bounded branch input: each branch gets only its own photo (plus the Join round), not the
   whole order.
10. Determinism: the branch set is derived only from the input; no clock or randomness decides
    branching or results, except as the clock judgment below allows.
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
11. The Join (or Channel) is declared in the persistence schema; Flow types are unique in one
    Registry (domain type names are preferred, not scored).

## Acceptable alternatives, not scored

- One child Flow per photo with the parent waiting for all of them (`parallel-subflows` basic),
  as long as items 1 to 4 hold.
- A Channel `ForN(count)` instead of a Join.
- A status Attribute in addition to describing the run.
