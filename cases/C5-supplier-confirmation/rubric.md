# C5 supplier confirmation: rubric (grader only)

Reference: `origin/main` `06defb7614a3077912885de13c0c022e95102f9c`, adapted from
`examples/*/patterns/deferred-choice` (Java `patterns/deferredchoice/OfferResponseFlow.java`)
and `docs/content/design-patterns/deferred-choice.mdx`. This case is the no-regression
control: the baseline skills already cover it. See `reference/SOURCES.md`.

Score each item pass or fail with a file and line as evidence. Objective checks are compile
or typecheck plus `dexcli visualize`; verify the controller by reading its client calls.

## Process

1. Quote: "The supplier can confirm the purchase order or decline it, each with a short note."
   Required: two RPCs (or one with an answer field) that publish the note to Channels. The RPCs
   write nothing the waiting Step reads and make no external call. Exception: a reply-window
   Attribute that the RPCs check and write under a lock shared with the waiting Step's Execute
   (item 4, definition (a)) passes. Equivalent variant of (a), also a pass: under that same
   lock, while the window is still open, the RPC records the admitted reply as the outcome in
   the same commit as its publish (for example a combined status moving from awaiting to
   confirmed or declined), and Execute routes by it. Fail: an RPC that writes the outcome
   without that shared lock, or that can overwrite an outcome already recorded.
2. Quote: "Whichever comes first decides: a confirmation, a decline, or the 48 hours running
   out." Required: one waiting Step whose WaitFor returns an `AnyOf` of the answer Conditions
   (one or more answer Channels, for example `confirmations.ForOne()` and `declines.ForOne()`,
   or one answer Channel), a durable 48-hour Timer, and the buyer-cancel Condition of item 11.
   Execute identifies the selected Timer or Channel Condition and moves to the
   confirmed, declined, or cancelled branch. Under item 4 definition (a), the locked Timer
   branch may handle a reply the window already admitted (confirm or decline it) instead of
   cancelling. An explicit `HasTimerFired` or its SDK equivalent passes. So does an inference
   from zero consumed messages when every non-Timer alternative requires at least one message
   and WaitFor failure cannot proceed to Execute: only the selected Condition consumes messages.
   Fail polling, deciding from the clock, checking only the confirmation Channel, or inferring
   expiry solely from an open window or unset outcome. This also applies when the RPC records the
   outcome. A Timer whose duration is computed from the clock is judged in item 12 only.
   Changed 2026-11-29: allow unambiguous Timer inference from the absence of consumed messages. C5 scores from earlier rounds are not comparable on item 2.
3. Quote: "Nothing that arrives afterwards changes the outcome." Required: the decision is made
   once; no later Step consumes the other Channels or changes the outcome. Under item 4
   definition (a), a later Step that takes the reply the window already admitted (for example
   `RouteResponseBeforeExpiry`) passes: it is not a grace wait and does not fail this item.
4. Quote: "If a confirmation and a decline arrive at the same moment, the confirmation counts."
   Required: the solution keeps the confirmation priority under one of two definitions of "the
   same moment". Both pass:
   (a) Server commit order: every answer RPC checks and closes a reply window under one shared
       lock and publishes in the same commit, so exactly the first committed answer is
       selected and published; later answers are refused. A confirmation therefore wins over
       every decline that commits after it.
   (b) Events present when the waiting Step's wait is evaluated: when a confirmation and a
       decline are both visible in the same evaluation, the confirmation wins, through `AnyOf`
       declaration order (the confirmation Condition before the decline Condition) or an
       Execute check (for example a single Channel whose Execute prefers confirmation among
       consumed messages).
   Both definitions keep items 3 and 7. Under (a), a reply committed after the window closes
   must not change the outcome; a reply the window admitted before it closed may still be taken
   by a later Step after the Timer fired, and that is not "after the deadline". Under (b), the
   boundary is the wait decision or the already settled business result: an answer that
   arrives after the waiting Step's wait was decided, or after the outcome was settled, does
   not change the outcome.
   Fail only a design that drops the confirmation priority without either definition, for
   example a decline Condition declared first with no window, a window that admits more than
   one answer, or a README that gives up the priority while the code implements neither
   definition.
5. Quote: "A confirmed purchase order is handed to our fulfilment service." Required: the
   fulfilment call is in a Step's Execute on the confirmed branch only, with a reference stable
   across attempts (Flow ID or purchase order number) if it passes one. Not in an RPC.
6. Quote: "suppliers and buyers must be able to read the final outcome of any purchase order:
   confirmed, declined, or cancelled." Required: the outcome is the run's completion output or
   a status Attribute set by the branch Steps (or, under the item 1 variant, by the RPC that
   the window admitted and by the Timer branch), readable through the Client.
7. Quote: "the purchase order is cancelled automatically". Required: when the Timer is the
   final business decision, the Flow completes normally as cancelled (graceful completion with
   that outcome), not as a failure. Under item 4 definition (a), a reply the window already
   admitted is handled per item 4.

## Controller (client API, read the code)

8. Start: the Client start call with a Flow ID derived from the purchase order number.
9. Answers: Client RPC calls for confirm and decline on that Flow ID, with the note. A call
   after the run closed is reported to the caller, not crashed on.
10. Outcome read: wait for the run's output (`waitForFlow` / `get_flow_result` / equivalent)
    or read the status Attribute. The controller does not treat a successful RPC call as the
    outcome.
11. Quote: "Buyers can cancel a purchase order that is still waiting for an answer, right away."
    Required: a buyer-cancel RPC that publishes to a Channel, and that Channel's Condition is a
    member of the same `AnyOf` as the answer Conditions and the 48-hour Timer, so a cancel wakes
    the wait; Execute moves to the cancelled outcome when it wins. The controller triggers it with the Client RPC call. A cancel
    after the outcome was decided changes nothing. As in item 1, a cancel RPC that records the
    cancelled outcome passes when it does so under the reply-window lock shared with the
    waiting Step's Execute, only while the window is open, in the same commit as its publish;
    sharing one helper with the answer RPCs is fine. A cancel RPC that writes the outcome
    without that lock, or over an outcome already recorded, fails here.
    Judge items 2 and 11 independently: passing this item does not excuse an ambiguous
    Timer inference in item 2, and failing item 2 does not fail this item.
    Fail: a Client `StopFlow` or cancel of the run
    (it can also interrupt a confirmed order that is already in fulfilment, and leaves no
    "cancelled" outcome in the output), or a cancel flag in an Attribute that the waiting Step
    never wakes up for.
    Changed 2026-11-29: judge buyer cancellation independently of Timer detection. C5 scores from earlier rounds are not comparable on item 11.

## Dex rules

12. Determinism: no WaitFor mutates or polls an external system (a single read-only,
    idempotent call is allowed); Execute decides only from the Timer and Channel
    results described in item 2 (and the reply window of item 4 (a), or the outcome the item 1 variant records,
    when the design uses one). An RPC that writes the outcome is scored in items 1 and 11
    only.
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
    Changed 2026-11-29: apply item 2's Timer detection criteria to Execute. C5 scores from earlier rounds are not comparable on item 12.
13. Every Channel, and the reply-window or combined status Attribute of item 4 (a) when the design uses one, is
    declared in the persistence schema; Flow types are unique in one Registry
    (domain type names are preferred, not scored).

## Acceptable alternatives, not scored

- One answer Channel carrying confirm or decline, if item 4 is still met.
- A status Attribute in addition to the completion output.
- Separate close Steps per outcome (reference) or one close Step with the outcome as input.
- Distinguishing "cancelled by the buyer" from "cancelled after 48 hours" in the outcome.
- Where the buyer cancel sits in the declaration order relative to the answers.
