# C9 refill reminders: rubric (grader only)

Reference: `origin/main` `e3a1fd3935990a0c96524c4b97ec7bd752f61359`, adapted from
`examples/*/patterns/reminders` and `examples/*/primitives/proceed-on-wait-failure`
(Python and Rust: `proceed_on_wait_failure`), with
`docs/content/design-patterns/durable-timer/reminder.mdx` and
`docs/content/design-patterns/failure-handling/wait-for-failure-recovery.mdx`.
See `reference/SOURCES.md`.

Score each item pass or fail with a file and line as evidence.

## Reminders

1. Quote: "The first reminder goes out at that time. After that, a reminder goes out every 3 days."
   Required: one Flow per prescription. The first wait is a durable Timer whose delay reaches
   the parsed instant; later waits are 3-day Timers. Each reminder is one Step execution that
   moves back to the reminder Step after sending. Released Dex Timers take a relative delay
   and have no absolute-time form, so the delay is computed from the parsed instant (the
   reference uses the Context's first-attempt time, a time Dex supplies). The first reminder
   may be late by Dex scheduling delay, for example while no Worker takes the Step; that
   tolerance is accepted, and no drift compensation is required. Fail: a sleep, an external
   scheduler, or a loop inside one Execute that sleeps for days.
2. Quote: "Reminders end for good as soon as the patient refills the prescription or replies
   STOP. No new reminder may be sent after that; a reminder that is already being sent may still
   arrive. The pharmacist must see which of the two ended them."
   Required: two RPCs (refill, opt-out) that publish to Channels; every reminder wait is
   `AnyOf(Timer, Refilled.ForOne(), OptedOut.ForOne())`. Execute identifies the selected Condition and
   sends only when the Timer fired; otherwise it records `refilled` or `opted-out` and completes.
   Fail: RPCs that only set an Attribute (the Timer still fires and a reminder goes out), or an
   Execute that treats empty results as a fired Timer when a WaitFor failure can also yield
   empty results. If only a fired Timer can produce empty results, that check is sufficient.
   Two designs pass:
   (1) An already-decided send may complete: once a reminder's send is decided (its Timer won,
       or the unreadable-time path proceeded), a refill or STOP that arrives before that send
       finishes may not stop it, and every later wait still receives the refill or STOP and
       ends the reminders.
   (2) The send decision is committed under a lock that the refill and STOP RPCs also take
       (for example a persisted ending they write), and the SMS call then runs in the next,
       unlocked Step.
   A locked RPC can be refused under contention: at once on Dex releases without RPC lock
   waiting, and after the lock wait (default 30 s) or when 64 RPCs already wait on the key on
   later releases. Pass only when the refused caller recovers as the quote requires: a
   durable retry (a Step retry, or a controller retry of an idempotent RPC), or a 'try again'
   answer where the quote allows one. Fail when a Step holds the lock across an external
   call, its retries, or a polling wait, and the refused RPC's caller neither retries nor
   is allowed to be refused.
   A lock shared only among Steps may cover the send.
   Changed 2026-11-29: allow unambiguous Timer inference and require recovery from RPC lock refusal across Dex releases. C9 scores from earlier rounds are not comparable on item 2.
3. Quote: "A patient must never get the same reminder twice."
   Required: the SMS call is in Execute with a reference derived from the Flow ID and the
   reminder number (stable across retries). Fail: random or clock-based references.
4. Quote: "Pharmacists need to see how many reminders were sent."
   Required: a sent-count Attribute written by the reminder Step after each send, plus the
   ending reason, readable through the Client.

## Unreadable time (WaitFor failure recovery)

5. Quote: "Some partner pharmacies enter times that cannot be read. Then the first reminder goes
   out right away, the rest follow every 3 days, and the pharmacist sees that the chosen time
   was unreadable. Such a prescription must not fail or get stuck."
   Required behavior: an unreadable time leads to an immediate first reminder, an
   `unreadable-time` flag the pharmacist can read, and the normal 3-day reminders after it. The
   run neither fails nor retries forever.
   Reference design: the first reminder Step parses the text and builds the Timer in WaitFor.
   Its options set a bounded WaitFor retry (for example 2 attempts) and `WaitForFailure =
   proceed`. Execute checks `waitForMethodFailed()`, sets the flag, and sends at once.
   Acceptable alternative (pass): an earlier Execute parses the time and branches to an
   immediate-send path, as long as the behavior above holds.
   Fail: a parse error that fails the run, a WaitFor that retries without a bound, or a fallback
   that silently waits 3 days before the first reminder.
6. Quote: "Our partner pharmacies enter it as text with a time zone" (the time zone is part of
   the input)
   Required: the parse uses the given time zone to compute an absolute instant; it does not
   assume the Worker's local zone. Parsing is deterministic and calls no external system.
   Not scored: time-zone alias casing, years below 100, and time-zone data versions.

## Controller (client API, read the code)

7. Start with a Flow ID derived from the prescription; invoke refill and opt-out RPCs; read the
   sent count, the ending reason, and the unreadable flag through the Client.

## Dex rules

8. No WaitFor mutates or polls an external system (a single read-only, idempotent call is
   allowed). The interval's production default equals the business duration of 3 days; tests
   may override that configuration. A production value that is shorter or longer fails.
9. Every Attribute and Channel is declared in the persistence schema; Flow types are unique in
   one Registry (domain type names are preferred, not scored).

## Acceptable alternatives, not scored

- One Channel with an `ending reason` payload instead of two Channels.
- A separate Step for the first reminder and one for the repeating reminders.
- An upper bound on the number of reminders.
