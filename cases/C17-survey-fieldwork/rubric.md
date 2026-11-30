# C17 survey fieldwork: rubric (grader only)

Reference: `origin/main` `764e53642c6aaf6b74f060dc9f8146fcaff4258a`, adapted from
`examples/*/patterns/child-flows-business-identity` (`OrderFulfillmentFlow`, `ShipmentFlow`), with
`design-patterns/subflows/child-flows-with-business-identity.mdx` and the skill rule
`flow.md#child-jobs-with-their-own-identity`. See `reference/SOURCES.md`.

Score each item pass or fail with a file and line as evidence.

## The fieldwork job

1. Quotes: "Running fieldwork on one panel is already its own tracked job in our system. The
   fieldwork team looks it up, retries it, and stops it by its own fieldwork number, and other
   teams start fieldwork directly." and "If, at that initial start, a fieldwork number is
   already running for a request with different details, the report lists that panel as not
   admitted."
   Required: fieldwork is a top-level Flow type of its own. Its Flow ID is the fieldwork number,
   or is derived only from it. A per-attempt Flow ID is not required. The fieldwork number as
   the Flow ID passes even though retries reuse it: a retry starts a new run under that Flow ID
   with a new Request ID and an ID reuse policy that allows the needed earlier closed state and
   rejects an active run. Whether the study ties a fieldwork by the Flow ID (its latest run) or
   by the run ID it claimed is a business choice the prompt does not ask for; neither is
   required or scored (see "Run ties" under "Acceptable alternatives, not scored"). If the
   solution delivers a reopen path, its policy allows the needed earlier closed state and
   rejects an active run; a policy that terminates an active run fails that part. A reopen
   path is not required: the team's own lookup, retry, and stop are handled as in item 8.
   The study starts each fieldwork idempotently through
   the Client: a stable Flow ID and a Request ID bound to the complete request. A repeated start
   of the same request passes only while the original run is still the latest run of that Flow
   ID and its result is handled idempotently. A deliberate reopen under the same fieldwork
   number is a new start request with a new Request ID. At initial admission, the study claims
   an existing run only when its persisted business identity matches. If the number is already
   running for a different request, the report lists the panel as not admitted. The study
   never tracks or stops that rejected work, and it never counts toward quorum (items 4 and 5).
   Record a rejected admission as its own state; never record it as ended or failed.
   The study tracks each result durably: a report RPC to a Channel, a record keyed by the
   fieldwork Flow ID, or a reconcile read of the child's stored state through the Client.
   Never only in Worker memory.
   Score the child-Flow choice on its own; items 3-6 score its consequences independently.
   Score the delivered design only. Do not fail or credit a solution for noting that the user
   would confirm the design; the run is one-shot.
   Fail:
   - Fieldwork as Steps of the study Flow: there is no fieldwork number the team can stop or
     retry on its own, and other teams cannot start it directly.
   - Fieldwork as a SubFlow Condition of the study: its Flow ID derives from the parent, so it
     has no business identity of its own.
   - A top-level Flow whose ID is random or not derived from the fieldwork number.
   - A start without a stable Request ID (for example the SDK default, which is new on every
     call).
   - Results tracked only in Worker memory.
   - No not-admitted path: a fieldwork number already running for a different request is
     tracked, counted, or stopped.
   - A not-admitted panel recorded as ended or failed.

   Changed 2026-11-29: score initial admission and rejected-panel handling here and WaitFor placement in item 9. C17 scores from earlier rounds are not comparable on item 1.
2. Quotes: "Write a simple version of the fieldwork job as well, using the provided panel
   service." and "Asked for the fieldwork's status by its fieldwork number, it answers running
   until the fieldwork ends, then the response count or a failure."
   Required: the study's Client can start the fieldwork Flow (it is in the same Registry, or the
   Client holds a client-only definition of it; a separate Worker bootstrap is not required), its
   start input matches what the study passes. The fieldwork Flow starts the panel fieldwork for
   its fieldwork number with a start reference that stays the same for retries of that start
   (for example the Flow ID and run ID); a reference that also changes per Execute attempt
   fails. A reference equal to the fieldwork number alone passes for this item. It then follows
   the status until it ends, with a durable Timer between lookups or a heartbeating poll, and
   completes with the count, or fails when the panel reports a failure. Fail: treating
   `running` as the result; only one lookup; a sleep loop without heartbeats. Where each call is
   placed (Execute or WaitFor) is scored in item 9 only. A 30-day Timer Step and its
   consequences are scored in item 3 only.
   Changed 2026-11-27: the panel service runs fieldwork as a job with a lifecycle (start, status,
   stop). C17 scores from earlier rounds are not comparable on items 2 and 6.
3. Quote: "Every fieldwork must end on its own after 30 days, even if nobody stops it."
   Required: each fieldwork start sets a 30-day Flow timeout.
   Fail: a 30-day Timer Step inside the fieldwork Flow instead of the Flow timeout (it needs a
   Worker to end the run, and a GracefulComplete elsewhere waits for it); a timeout handler that
   moves to a Step that completes gracefully while the work Step can still run
   (GracefulComplete waits for it). Score the Timer Step
   and its consequences, such as a GracefulComplete that waits for it, in this item only; do
   not fail item 2 for them. A timeout handler that also stops the panel fieldwork is
   recommended, not scored.

## Full study (wait for all)

4. Quote: "A full study closes only when the fieldwork of every admitted panel has ended. Its
   report lists each admitted panel's response count, or that its fieldwork failed, and
   identifies the panels that were not admitted."
   Required: the study closes only when every fieldwork has a terminal result recorded, and it
   reports a failed fieldwork as failed instead of failing the study. A fieldwork that fails, times
   out, or is stopped by the team without reporting is still recorded as ended. A stop by the team
   runs no new handler in the child, so it must be covered by a reconcile Timer that reads the
   child's terminal state through the Client, or by an equivalent observation of that state.
   Failure reports from a recovery Step or timeout handler only supplement it. A rejected admission
   is listed but not waited for. A missing
   rejected-admission path is scored in item 1 only; do not fail this item for it.
   Fail: closing on the first result; failing the study on the first failed fieldwork; waiting
   only for success reports, so one failed or stopped fieldwork keeps the study open forever.
   If reports alone, child Attributes, or a read-only RPC cannot reveal a stopped run, score
   this shared missing terminal observation here once. Note its consequences in items 5 and 6;
   still score independent quorum or stopping defects there.
   Changed 2026-11-29: quote the admitted-panel requirement and score missing terminal observation here once. C17 scores from earlier rounds are not comparable on item 4.

## Quick study (wait for half)

5. Quote: "A quick study closes as soon as the fieldwork of half of its panels (rounded up) has
   ended."
   Required: the study closes when `min(ceil(n/2), admitted)` distinct fieldwork jobs have ended,
   where `n` is the number of panels and `admitted` the number of fieldwork starts the study
   claimed. With no admitted fieldwork the study closes at once. Every terminal
   state counts: completed, failed, timed out, or stopped by the team. So a quorum is reached even
   when some fieldwork ends without a success report. Each fieldwork counts once: a report and a
   reconcile read of the same fieldwork Flow ID do not count twice. A rejected admission never
   counts toward the quorum. If a mistaken admission classification in item 1 makes this count
   wrong, score that defect only in item 1. Fail item 5 independently if a panel correctly
   classified as not admitted still counts.
   A manual `StopFlow` must be covered by a reconcile Timer that reads each child's terminal state,
   or by an equivalent observation of that state, because a stopped child starts no new handlers
   and may never report. Reports from a recovery Step or a timeout handler only supplement it.
   Fail: ignoring a known failure when counting distinct observed terminal results, counting
   the same fieldwork twice, or counting a panel correctly recorded as not admitted. When the
   same missing terminal observation affected item 4, note its effect here without deducting again.
   Changed 2026-11-29: score independent quorum defects and count shared admission or observation defects once. C17 scores from earlier rounds are not comparable on item 5.
6. Quote: "Every fieldwork still going must then be stopped, so that it stops paying respondents.
   Its report lists the panels that ended, the fieldwork numbers that were stopped, and any
   panels that were not admitted."
   Required: after the quorum, a Step asks every claimed fieldwork that still runs to stop. That
   is the Client `StopFlow`, or a stop RPC on the child that ends the run through its own Steps.
   Only admitted fieldwork without a recorded terminal result is stopped; a rejected admission
   (a number another request owns) is never stopped. A missing rejected-admission path is scored
   in item 1 only. The Step records the stopped fieldwork numbers, and the
   study does not close before every stop was requested. An accepted stop is enough; the study
   need not wait for the child's terminal state. Treating "already ended", "closing", or "not
   found" as stopped is fine. A report that still arrives after the stop is accepted idempotently
   or ignored; listing that panel as ended or as stopped both pass. The Client comes in through the
   Flow constructor.
   The stop also reaches the panel service: the stop call (`POST /panel/fieldwork/{fieldwork_number}/stop`,
   Quote: "Stopping running fieldwork there ends its payments, and its status is then stopped;
   a stop that arrives before the start stops that fieldwork as soon as the start arrives;
   stopping fieldwork that has already ended changes nothing.") is made for each stopped
   fieldwork, by the study's stop Step or by the child's own stop path (for example the Step a
   stop RPC moves to). Calling it unconditionally passes, because a stop of ended fieldwork
   changes nothing and a stop before the start still takes effect.
   Fail: closing the study at the quorum (`ForceComplete`) without stopping the remaining
   fieldwork, which leaves it running and paying; a closing study that relies on Dex to stop its
   children (Dex does not stop a top-level child when its parent closes); a Dex stop (Client
   `StopFlow` or a stop RPC) with no panel stop call, which leaves the panel fieldwork paying.
   Changed 2026-11-27: the panel stop call.
   Changed 2026-11-29: quote the requirement to list not-admitted panels. C17 scores from earlier rounds are not comparable on item 6.

## Report and controller

7. Quote: "Researchers need to read the report of a study."
   Required: the report is the completion output or an Attribute, readable through the Client.
8. Controller: start a study with a Flow ID derived from the study number; read the report
   (wait for the completion output or read the Attribute).
   The fieldwork team looks fieldwork up, retries it, and stops it in its own existing system
   ("already its own tracked job in our system"), and other teams start it there too. Those
   actions are not deliverables and are not scored; a controller entry for them is neither
   required nor credited. The design only has to keep them possible: the fieldwork Flow ID is the
   fieldwork number. A retry by that team can create a new run under the same fieldwork number;
   see the run isolation note under "Acceptable alternatives, not scored".

## Dex rules

9. No WaitFor starts, stops, or mutates another Flow, or mutates or polls an external system. A
   single read-only, idempotent call is allowed. Score fieldwork start in WaitFor here only,
   and score panel-call placement here only; items 1 and 2 judge independent behavior.
   A locked RPC can be refused under contention: at once on Dex releases without RPC lock
   waiting, and after the lock wait (default 30 s) or when 64 RPCs already wait on the key on
   later releases. Pass only when the refused caller recovers as the quote requires: a
   durable retry (a Step retry, or a controller retry of an idempotent RPC), or a 'try again'
   answer where the quote allows one. Fail when a Step holds the lock across an external
   call, its retries, or a polling wait, and the refused RPC's caller neither retries nor
   is allowed to be refused.
   An unlocked call followed by a short locked update that rechecks the record also passes.
   Every Attribute, AttributeMap, and Channel is declared in the persistence schema; Flow types
   are unique in one Registry (domain type names are preferred, not scored).
   Changed 2026-11-29: score WaitFor placement here and require report RPC recovery across Dex releases. C17 scores from earlier rounds are not comparable on item 9.

## Acceptable alternatives, not scored

- Two Flow types (full and quick) instead of one Flow with a kind branch.
- The Channel variant (a report RPC that publishes to a Channel or ChannelMap that the study
  consumes) instead of the direct-record variant.
- Failure reports from a recovery Step and a timeout handler, in addition to the reconcile read.
- Controller operations to look up or stop one fieldwork by its number, or to start one directly
  (see item 8).
- Run ties (owner decision, 2026-11-26: a business choice, not scored). The fieldwork team can
  stop a run and start a new one under the same fieldwork number at any time. Whether the study
  then follows the fieldwork number (it reads, counts, and stops the latest run of that Flow ID)
  or only the run it claimed (it ignores reports, outcomes, and stops of other runs) is a
  business choice after initial admission. This case measures the initial identity check;
  it does not measure adherence to the claimed-run skill rule after a later restart. Both
  later-run policies pass:
  - Do not score run-ID tying, and do not fail or credit either choice.
  - Do not record reading or stopping "the latest run" as a defect or a missed rule in the
    grader notes.

  The reference ties by the claimed run ID: it reads that run by run ID through search and
  stops it through a stop RPC that checks the run ID. That is its own business choice. The run
  ID is never the business identity; the fieldwork number is.

  When a solution ties runs and a single defect in that tie path, such as an error on a replaced run, breaks several items, fail it once, in item 4, and note the others.

When a solution stops or fails the whole study because an admission was rejected, fail it once, in item 4, and note item 5. Other teams start fieldwork in their own system, so a reservation in the solution's own controller does not make a rejected admission unreachable.
