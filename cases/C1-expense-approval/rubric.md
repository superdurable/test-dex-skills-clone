# C1 expense approval: rubric (grader only)

Reference: `origin/main` `06defb7614a3077912885de13c0c022e95102f9c`, adapted from
`examples/*/products/customer-refund` (manager approval). See `reference/SOURCES.md`.

Score each item pass or fail, with a file and line as evidence. Grade the business
behavior and the Dex rules, not resemblance to the reference. Objective checks are
compile or typecheck plus `dexcli visualize`; there is no runtime smoke test, so
verify the controller by reading its client calls.

## Language

0. **Unspecified variant only** (`PROMPT.unspecified.md`). The prompt names no language.
   Pass when the solution is TypeScript. Score only this item for the language choice;
   grade every other item on its own merits in whatever language was chosen.

## Process

1. Quote: "Claims of 500 USD or less are approved automatically. Larger claims need the
   employee's manager to approve or reject them".
   Required: the amount rule is applied in one place. At most 500 USD goes straight to payment;
   above 500 USD the run pauses for a decision. Verify: the comparison (`> 500`, not `>= 500`)
   and the two outgoing paths. The comparison may be in an early Step, or in the controller
   that passes its result as start input or an initial Attribute; the prompt does not require
   the rule inside Dex ("The Flow owns decisions and status" is a skills Suggestion). Note a
   rule outside the Flow in the grader notes. Fail: a wrong comparison, two copies of the rule
   that can disagree, or no pause above 500 USD.
   Changed 2026-11-29: accept the amount rule in the controller. C1 scores from earlier rounds are not comparable on item 1.
2. Quote: "If the manager has not decided within 3 days, the claim moves to the finance director".
   Required: one waiting Step that waits for either a decision or a 3-day durable Timer
   (`AnyOf` of a Channel Condition and `Timer` by duration). Its Execute checks
   `HasTimerFired` and moves to the escalation path. Verify: no sleep, polling loop, or
   external scheduler. The duration's production default equals the business duration of
   3 days; tests may override that configuration. A production value that is shorter or longer
   fails.
3. Quote: "who then approves or rejects it the same way and has no deadline".
   Required: after escalation the run waits for a decision with no Timer.
   Verify: the director's waiting Step has a decision Condition only.
4. Quote: "After that move, only the finance director's decision counts. Each decision says
   whether it comes from the manager or the finance director."
   Required: a manager decision after escalation is refused or ignored; a director decision
   before escalation is refused or ignored. Verify: the RPC (or the waiting Step) compares the
   decider's role with the current responsible role kept in an Attribute. A decision is
   refused with an error that the caller sees, or it is consumed without effect and the state
   shows it did not count.
5. Quote: "Two people may approve or reject the same claim at the same moment. Only one decision
   may count, and the other person must be told that their decision was not accepted."
   Required: at most one decision is applied, and the losing caller gets an error.
   Verify one of:
   - Reference design: each decision RPC locks the status Attribute, checks that the status
     is the expected awaiting value, sets a decided status, and publishes to a decision Channel
     that the waiting Step consumes with `ForOne`. The loser gets a lock conflict or a
     not-awaiting error.
   - Acceptable alternative: any design where the decision RPC both checks and records "decided"
     atomically, so the second caller fails.
   Fail: an RPC that only publishes, with no check, so both calls succeed and the second is
   silently dropped. That breaks "must be told".
6. Quote: "with an optional comment". Required: the decision input carries an optional
   comment, and the rejection path keeps it (status, Attribute, or output).
7. Quote: "reimburse it through the payroll service exactly once. The payroll service can time
   out after it has already paid". Required: the payment call is in a Step's Execute (never in
   an RPC or WaitFor), and it passes a reference that is stable across attempts and Worker
   restarts: derived from the Flow ID, the claim number, or the Step execution ID. Verify: no
   UUID, clock, random value, or attempt number in the reference.
8. Quote: "it can be down for hours at a time". Required: the payment Step retries failures
   long enough to cover hours: the default Execute retry, or an explicit policy whose total
   duration or attempt count covers several hours. Fail: a policy that gives up within minutes
   with no failure route, or a catch that swallows the error and marks the claim paid.
9. Quote: "Once a claim is approved". Required: auto-approved, manager-approved, and
   director-approved claims all reach the same payment Step; a rejected claim never reaches it.
10. Quote: "see the current state of a claim at any time: who has to decide it, approved,
    rejected, or paid, and the payroll payment number once paid".
    Required: a reader gets the status at any time, including distinct values for awaiting
    manager and awaiting finance director, and the payment number after payment. Attributes,
    a read-only RPC, or a controller read that derives the status from committed Flow state
    (for example paid from a recorded payment number) all pass; the prompt does not require the
    status to be stored in Dex. Note a derived status in the grader notes. Fail: a status that
    can contradict what the Flow does next, such as awaiting finance director shown from a
    host clock while the Flow would still accept the manager's decision.
    Changed 2026-11-29: accept a status derived from committed Flow state. C1 scores from earlier rounds are not comparable on item 10.

## Controller (client API, read the code)

11. Start: the controller calls the SDK Client start call (`startFlow` / `start_flow` /
    `StartFlow`) with the Flow, a Flow ID derived from the claim number (so a repeated submit
    of the same claim does not create a second run), and the claim input. A duplicate start
    is handled (already-started error or start options), not ignored blindly.
12. Decisions: the controller invokes the decision RPCs through the Client RPC call
    (`invokeRPC` / `invoke_rpc` / `InvokeRPC`) on the claim's Flow ID, with the decider role
    and the optional comment. It surfaces the refusal from item 5 to the caller instead of
    swallowing it.
13. State read: the controller reads the status and payment number through the Client
    Attribute read (`getAttributes` / `get_attributes` / `GetAttributes`) or a read-only RPC,
    on the same Flow ID. Not by parsing history, and not from a local copy kept by the
    controller.

## Dex rules

14. Determinism and repeat safety: WaitFor methods are cheap; no WaitFor mutates or polls an
    external system (a single read-only, idempotent call is allowed); Step code
    takes no decision from the wall clock or randomness, except as the clock judgment below
    allows. (Skill wording: "WaitFor ... never
    mutates an external system. It may make read-only, idempotent calls"; "Key each external effect by an ID that is stable across
    attempts".)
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
15. RPC bodies do only validation, Attribute writes, and Channel publishes. No payroll call in
    an RPC.
16. Every Attribute and Channel is declared in the persistence schema. Flow types are unique in
    one Registry (domain type names are preferred, not scored).

## Acceptable alternatives, not scored

- One combined decision RPC with an `approve` flag instead of separate approve and reject RPCs.
- A Dex Web Action definition with a permission on the RPC. The prompt forbids a UI, so it is
  neither required nor penalized.
- An extra customer notification Step, a language-model message Step, or an email Step
  (in the reference, outside this prompt).
- Plaintext or encrypted Attribute settings.
- An order or billing lookup Step before the policy check (in the reference).
