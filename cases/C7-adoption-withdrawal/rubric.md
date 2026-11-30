# C7 adoption withdrawal: rubric (grader only)

Reference: `origin/main` `e3a1fd3935990a0c96524c4b97ec7bd752f61359`, adapted from
`examples/*/patterns/cancel-case` (Rust: `control_patterns/cancel_case`) and
`docs/content/design-patterns/cancel-case.mdx`. See `reference/SOURCES.md`.

Score each item pass or fail with a file and line as evidence. Grade the business behavior
and the Dex rules, not resemblance to the reference. Objective checks are compile or
typecheck plus `dexcli visualize`; verify the controller by reading its client calls.

## Process

1. Quote: "In our system a home visit is already its own tracked job: the visit team looks it
   up, retries it, and stops it by its own visit number, and partner shelters also start home
   visits directly."
   Required: the home visit is its own Flow type (a `HomeVisitFlow` or similar) that the
   application starts and waits for, so the visit has its own Flow ID, history, and lifecycle.
   Reference: a SubFlow Condition in the visit Step's WaitFor.
   Acceptable alternative: a Step that starts the visit Flow through the Client with a stable
   Flow ID and then waits for its result durably (for example a Channel message the visit
   Flow publishes back through an RPC). Both designs pass equally: the prompt itself states
   that the visit is an existing separate job, so the SubFlow evolution gate does not decide
   between them. Fail: the visit done as Steps of the application Flow, or as a plain
   function call.
2. Quote: "A visit can take up to 3 weeks and ends with pass or fail. Write a simple version
   of the home-visit job as well, using the provided visit service." and "Asked for the
   visit's status by its visit number, it answers scheduled until the visit is done, then pass
   or fail."
   Required: the visit Flow is registered in the same Registry as the application Flow (a
   separate Worker bootstrap is not required), and its start input matches what the
   application passes. The visit Flow books the visit (`POST /visits/home-visits`) for its
   visit number (its Flow ID) with a booking reference that stays the same for retries of that
   booking (for example the Flow ID and run ID; the visit number alone also passes); a
   reference that changes per Execute attempt fails. It then follows the status
   (`GET /visits/home-visits/{visit_number}`) until pass or fail, with a durable Timer between
   lookups or a heartbeating poll. The visit Flow's output is pass or fail, and the
   application reads it.
   Fail: treating "scheduled" as the result; a sleep loop without heartbeats; only one status
   lookup. Where each call is placed (Execute or WaitFor) is scored in item 13 only.
   Changed 2026-11-27: provided mock services.
   Changed 2026-11-27: the visit service is a job with a lifecycle.
3. Quote: "The applicant may withdraw at any time until the counselor has decided."
   Required: a withdraw RPC that publishes to a withdrawal Channel (it does not only set an
   Attribute). The visit Step waits `AnyOf(withdrawal, visit)`, and the counselor Step waits
   `AnyOf(withdrawal, decision)`. Fail: a withdraw RPC that only writes an Attribute (nothing
   wakes the waiting Step), or a counselor wait without the withdrawal Condition.
4. Quote: "If the home visit is still going, it must be stopped, so that no visitor is sent."
   Required: when the withdrawal wins in the visit Step, Execute reads the visit's Flow ID
   (`SubFlowID` or the stored ID) and stops it with the Client `StopFlow` before the
   application closes. "Not found", "not active", or "closing" from `StopFlow` is treated as
   already stopped. The Client is passed in through the Flow constructor (no global set later).
   The stop also cancels the visit at the visit service
   (`POST /visits/home-visits/{visit_number}/cancellation` with the visit number), because
   stopping the visit Flow alone leaves the booking scheduled and a visitor is sent. A cancel
   of a visit that is already done changes nothing, and a cancel that arrives before a booking
   still on its way cancels that booking on arrival (Quote: "a cancellation that arrives before
   the booking cancels that booking as soon as it arrives"), so cancelling unconditionally,
   before or after `StopFlow`, passes. Treating a not-yet-booked visit as nothing to cancel
   (skipping the cancel) fails.
   Fail: the application closes (ForceFail, ForceComplete, or `StopFlow` on itself) without
   stopping the visit, relying on Dex to stop it (a closing parent never stops its children).
   Fail also: `StopFlow` without the cancel call.
   Changed 2026-11-27: the visit service is a job with a lifecycle.
5. Quote: "If a withdrawal arrives at the same moment as a visit result or a counselor
   decision, the withdrawal wins."
   Required: the withdrawal priority holds under one of these definitions of "the same moment":
   (a) Server commit order: the withdraw RPC and the counselor decision RPC check and close
       one window under one lock, shared with the waiting Step's Execute, and publish in the
       same commit, so exactly the first committed request is accepted and later ones are
       refused. The design (README or design notes) states this definition. Equivalent
       variant, also a pass: under that same lock, while the window is open, the RPC records
       the admitted request as the outcome in the same commit as its publish (for example a
       status moving from awaiting counselor to approved, declined, or withdrawn), and Execute
       routes by it. Fail under (a): an RPC that writes the outcome without that shared lock,
       or that can overwrite an outcome already recorded. Definition (a) covers the RPC
       requests only; against the visit SubFlow result the withdrawal still wins by (b).
   (b) Both Conditions are ready in the same Dex observation. Dex picks the first ready
       `AnyOf` alternative in canonical order: Timers, then Channels in declaration order,
       then SubFlows. The withdrawal wins every such tie, and Execute checks it first.
       Against another Channel (the decision, or a visit result sent back through a Channel)
       the withdrawal Channel is declared first. Against a SubFlow Condition the withdrawal
       Channel wins by canonical order, whatever the argument order.
   (c) A business window declared in the README groups pending requests. A durable Timer ends
       it. A withdrawal received within that window wins; requests receive only a pending
       acknowledgment until the decision is committed. Closing the window fixes the candidates.
   Fail if the visit result or counselor decision wins a tie under the chosen definition, or
   if an RPC acknowledges a final decision that a later withdrawal can overturn. For example:
   the decision Channel comes before the withdrawal Channel with no window, a Timer stands for
   the visit result, or a window admits more than one request as final.
   Changed 2026-11-29: accept a durable business window for withdrawal priority. C7 scores from earlier rounds are not comparable on item 5.
6. Quote: "A withdrawal closes the application as withdrawn." and "A withdrawal after the
   counselor's decision changes nothing."
   Required: on a withdrawal the run ends with a withdrawn outcome (reference: `ForceFail` with
   a withdrawn reason and a `withdrawn` status Attribute; a graceful completion with a
   withdrawn status is equally fine). Once the decision's snapshot or closed window fixes the
   candidates, the run completes with that outcome. Fail a grace Timer that admits later
   withdrawals after this point. A pending decision in item 5(c) has not yet reached it.
   Changed 2026-11-29: fix the outcome when the decision snapshot or business window closes. C7 scores from earlier rounds are not comparable on item 6.
7. Quote: "After a passed visit, an adoption counselor approves or declines the application.
   A failed visit declines it."
   Required: a counselor decision RPC publishes to a decision Channel. After a failed visit
   the application declines without waiting for a counselor decision. Under item 5(c), the
   visit result may remain pending until the business window closes so a withdrawal can win.
   Changed 2026-11-29: allow a failed visit to remain pending within the business window. C7 scores from earlier rounds are not comparable on item 7.
8. Quote: "A home visit that nobody stops must still end on its own after 21 days."
   Required: the visit Flow is started with a Flow timeout of 21 days (SubFlow start options
   or Client start options), or the visit Flow ends itself after 21 days by an equivalent
   mechanism with the same guarantee. A direct partner start is not required; when the
   solution provides one, it applies the same 21-day bound. Fail: no 21-day bound on the
   visit Flow, or a timeout only on the application. When the 21-day Flow timeout ends the
   visit Flow, cancelling the visit at the visit service is recommended, not scored.
   Changed 2026-11-27: the visit service is a job with a lifecycle.
9. Quote: "Staff need to see the state of an application at any time and, after a withdrawal,
   which visit number was stopped."
   Required: a status Attribute updated at each stage (visiting, awaiting counselor, approved,
   declined, withdrawn) and an Attribute holding the stopped visit Flow ID, readable through
   the Client. The first status may be an initial Attribute in the start options or a write
   by the first Step (the reference); both pass.

## Controller (client API, read the code)

10. Start: the Client start call with a Flow ID derived from the application number.
11. Actions: the controller invokes the withdraw RPC and the counselor decision RPC
    (`invokeRPC` / `invoke_rpc` / `InvokeRPC` / Java and Rust equivalents) on that Flow ID.
12. Read: the status and stopped visit ID through the Client Attribute read or a read-only RPC.
    Clients withdraw through the RPC, never by calling `StopFlow` on the application.

## Dex rules

13. WaitFor methods change no external system: booking and cancelling the visit and
    `StopFlow` are in an Execute. A single read-only status lookup in WaitFor passes. This item
    alone scores call placement; items 2 and 4 do not fail for it.
    Changed 2026-11-27: the visit service is a job with a lifecycle.
14. Every Attribute and Channel is declared in the persistence schema; Flow types are unique in
    one Registry (domain type names are preferred, not scored). A Step that starts the visit SubFlow has no `-` in its Step type.

## Acceptable alternatives, not scored

- Separate approve and decline RPCs, or one decision RPC with a flag.
- A ChannelMap or one message per waiting Step for the withdrawal (only one Step waits at a time here).
- Recording the withdrawal reason or applicant comment.
