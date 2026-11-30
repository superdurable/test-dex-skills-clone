# C19 exam sheet marking: rubric (grader only)

Reference: `origin/main` `e3a1fd3935990a0c96524c4b97ec7bd752f61359`, adapted from
`examples/*/patterns/parallel-subflows` (`advanced_short_live_parent_flow`, `example_subflow`;
Java: `parallelsubflows/AdvancedShortLiveParentFlow.java`) and
`parallel-subflows/short-lived-parent.mdx`. See `reference/SOURCES.md`.

Score each item pass or fail with a file and line as evidence.

## The grading job

1. Quote: "Grading one sheet is already its own tracked job in our system: markers look it up and
   regrade it by its own grading number, and it takes from a minute to an hour."
   Required: grading is its own Flow type started per sheet by the session, registered in the
   same Registry as the session Flow (a separate Worker bootstrap is not required), calling the
   scoring service in Execute. Two designs pass equally: a SubFlow (the reference), or a
   top-level grading Flow that the session starts through the Client with a stable Flow ID and
   waits for durably, if the limit of 10 and the ending rule hold. Score the delivered design
   only; do not fail or credit a solution for citing the skill's SubFlow evolution gate or for
   noting that the user would confirm it.
   Fail: grading as plain Steps of the session with no grading Flow of its own.

## The session

2. Quote: "A session has a session number and starts with the first batch of sheets from the
   scanning stations."
   Required: one Flow per session (Flow ID from the session number). Its first Step publishes the
   first batch to the session's waiting Channel and starts the workers. An empty first batch is
   refused before the start, or handled by the same atomic ending rule as item 5. Fail only when
   the controller can start a session with an empty batch and the first Step then completes it
   directly, because a sheet sent before that Step would be lost. The first batch also respects
   the 2,000 limit (checked before the start).
3. Quote: "Our scoring license allows at most 10 sheets of a session to be graded at the same
   time."
   Required: at most 10 gradings of a session run at once, and all 10 slots are used while sheets
   wait. Reference: a fixed pool of 10 worker Steps, each taking one sheet (`ForOne`), grading
   it, and going back for the next. An equivalent durable mechanism with the same bound passes.
   Fail: one fork per sheet; an unbounded number of gradings.
4. Quote: "A session keeps at most 2,000 sheets waiting. A station that sends a sheet while the
   session is full is told to send it again later."
   Required: the send RPC checks the waiting Channel size and refuses at 2,000; otherwise it
   publishes. Stations send in bursts, so concurrent sends must not both pass the check at 1,999:
   the check and the publish are serialized (reference: an RPC lock on an Attribute that the
   first Step also locks) or an equivalent mechanism gives the same bound. The controller reports
   the refusal to the station; a lock conflict may be reported as "send again later".
   Fail: an unlocked size check that concurrent sends can overrun.
   The default `limits.maxChannelMessages` is 1,000. Two waiting Channels, or a deployment that
   raises the limit and says so, both pass. Do not call a split into two waiting Channels
   unnecessary in the grader notes.
5. Quote: "A session ends by itself as soon as no sheet is waiting and none is being graded. A sheet
   accepted at that very moment must not be lost; it is graded before the session ends."
   Required: a counter of sheets being graded, changed under the same Attribute lock by the Step
   that starts a grading (+1) and the Step that finishes it (-1). When the finishing Step sees zero,
   it returns `ForceCompleteIfChannelsEmpty` on every waiting Channel with a fallback that takes the
   next sheet. Fail: checking the Channel size in code and then completing (a sheet accepted in
   between is lost); a Timer that waits for silence; never completing; the counter updated without
   a lock.
6. Quote: "A sheet sent after the session has ended is refused, and the station is told so."
   Required: the controller surfaces the "Flow not running" error from the RPC as a refusal; it
   does not start a new session run under the same session number.

## Visibility

7. Quote: "Marking leads need to see how many sheets of a session are graded, being graded, and
   waiting."
   Required: a graded counter and the in-progress counter as Attributes, and the waiting count from
   the Channel size (read-only RPC), readable through the Client.

## Controller (client API, read the code)

8. Start a session with the first batch; send more sheets through the RPC; read the counts.

## Dex rules

9. Steps that start SubFlows have no `-` in their Step type. RPCs only validate, read sizes, and
   publish. Every Attribute and Channel is declared in the persistence schema; Flow types are
   unique in one Registry (domain type names are preferred, not scored). Only the worker Steps consume the waiting Channel.

## Time budget (added 2026-11-27)

10. The grading Step sets a time budget. Quote: "One scoring call answers within an hour."
    Required: the Step that calls the provided scoring service, whose call runs 1 minute to 1
    hour without heartbeats, sets a heartbeat timeout that covers the call (longer than 1
    hour), or heartbeats during the call (a background heartbeat while the call runs passes).
    The default method timeout (2 hours) covers the call; an explicit method timeout, if set,
    is longer than 1 hour. The retry budget is bounded: the default retry policy (4-hour total
    duration), explicit maximum attempts, or a total duration pass. The Step's method or
    heartbeat timeout bounds the attempt; pass cancellation (Go `ctx`, TypeScript
    `AbortSignal`, Python async cancellation, or the SDK equivalent) to calls that support it.
    A per-call timeout is not required. For a call that cannot observe cancellation (for
    example blocking I/O in Java, Rust, or synchronous Python), a client timeout is
    recommended, not scored; note its absence in the grader notes.
    Fail: the default heartbeat timeout with a silent scoring call (it fails a healthy grading
    and retries it); an explicit method timeout shorter than 1 hour; a retry policy explicitly
    set to never give up.
    Added 2026-11-27: provided mock services document the call's duration. C19 scores from
    rounds before 2026-11-27 have no item 10.

## Acceptable alternatives, not scored

- Starting gradings through the Client as top-level Flows with stable IDs, if the limit of 10 and
  the ending rule hold.
- An idle worker ending with `DeadEnd` while another worker owns the final completion.
- Run ties (owner decision, 2026-11-26): tying a grading job by its Flow ID (its latest run) or
  by a claimed run ID is a business choice the prompt does not ask for. Do not score it, and do
  not record reading the latest run as a defect in the grader notes.
- Controller operations to look up or regrade one sheet by its grading number, and a mapping
  from sheet to grading number: the grading Flow ID already gives markers that identity.
