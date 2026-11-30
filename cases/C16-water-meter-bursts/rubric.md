# C16 water meter bursts: rubric (grader only)

Reference: `origin/main` `e3a1fd3935990a0c96524c4b97ec7bd752f61359`, adapted from
`examples/*/patterns/drain-channels/external-publishing` (Python: `external_publishing`; Go and
TypeScript: `external-publishing` with its `controller`) and
`draining-channel-for-external-publishing.mdx`. Start identity follows the skill's Root Flow
admission rules. See `reference/SOURCES.md`.

Score each item pass or fail with a file and line as evidence.

## One short run per meter while there is work

1. Quote: "Readings of one meter must be handled in the order they arrived; different meters are
   independent."
   Required: the Flow ID is derived from the meter ID; readings for that meter go to one Channel
   with exactly one consuming Step (`ForOne`, or `AtLeast` processed in order). Fail: one Flow per
   reading (no order), or one Flow for all meters.
   "Arrived" is the order in which Dex accepts the readings of one meter (the start input first,
   then Channel publish order). Ordering two gateway requests that run at the same moment is not
   required.
2. Quote: "once all of its received readings are handled, nothing remains running for that meter
   until its next reading arrives."
   Required: after handling a reading, the consuming Step returns
   `ForceCompleteIfChannelsEmpty` on the reading Channel with a fallback back to itself. Fail:
   completing with a plain `GracefulComplete` or `ForceComplete` after checking the Channel size
   in code (a reading can arrive between the check and the completion); an inactivity Timer
   that keeps the run open; a run that never completes.
3. Quote: "Every reading must be added to the household's consumption record and then checked for
   leaks, which are two calls to our services."
   Required: both calls are in Execute (one Step or two in sequence), never in the RPC. The
   consumption call passes meter ID and sequence number as the reference.

## Accepting every reading

4. Quote: "Our meter gateway hands each reading to our controller as it arrives. Every reading must
   be accepted, including one that arrives while the meter's previous readings are just being
   finished."
   Required: the controller first invokes the publish RPC on the meter's Flow. If Dex reports the
   Flow is not running (not found or closed), it starts a new run with the same Flow ID and the
   reading as start input; the first Step handles that input (or publishes it to the Channel).
   If that start loses a race (already started), the controller invokes the RPC again.
   The start must succeed after the previous run completed: the start passes an explicit ID
   reuse policy that allows a new run once no run is active (`ALLOW_IF_NOT_RUNNING`,
   `IDReuseAllowIfNotRunning`). The default policy rejects every reused Flow ID, the same as
   `DISALLOW`, so it fails here.
   A resend of a reading that started a run that has since completed must be reported as accepted,
   not as an error: for example a start with a Request ID derived from the reading plus
   ignore-already-started (Dex then returns the run that reading started), or an equivalent
   mechanism with the same guarantee. A start Request ID from the reading without
   ignore-already-started gets AlreadyStarted for that resend on every round.
   Fail: always starting a new run (rejected while one runs, so readings are lost); the default
   or any reuse policy that rejects a new run after completion; swallowing the not-running error.
5. Quote: "The gateway may send the same reading again after a network error."
   Required: a repeated reading has no double effect: the consumption reference (meter ID plus
   sequence number) makes the repeat harmless, or the Step skips sequence numbers already applied.
   A resend may repeat the leak check (a read) and may count twice in the done count; only the
   consumption effect must not repeat.

## Visibility

6. Quote: "Operators need to see, while a meter's readings are being handled, how many of them are
   done."
   Required: a done-count Attribute written by the consuming Step, readable through the Client.

## Dex rules

7. The publish RPC only validates and publishes; it writes no Attribute that the consuming Step
   reads or locks. Only one Step consumes the reading Channel.
8. Every Attribute and Channel is declared in the persistence schema; Flow types are unique in
   one Registry (domain type names are preferred, not scored).

## Acceptable alternatives, not scored

- Taking all queued readings at once with `AtLeast(1)` and handling them in order in one Execute.
- Splitting the two service calls into two Steps.
- A Request ID derived from the reading for the start call (with ignore-already-started, see
  item 4).
- Validating the start reading the same way as a published one.
