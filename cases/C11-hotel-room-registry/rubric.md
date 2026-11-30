# C11 hotel room registry: rubric (grader only)

Reference: `origin/main` `e3a1fd3935990a0c96524c4b97ec7bd752f61359`, adapted from
`examples/*/patterns/entity-store`, `examples/*/patterns/wait-for-step-completion`, and the
revision wait of `examples/*/products/job-post`, with `entity-store.mdx`,
`responsive-update/step-completion.mdx`, and `responsive-update/attribute-match.mdx`. Start
identity follows the skill's Root Flow admission rules. See `reference/SOURCES.md`.

Score each item pass or fail with a file and line as evidence.

Changed 2026-11-26 (owner): registering now first asks the property management system for a
registration number, so the early-return value can only come from the first Step. Item 4 was
rewritten for it. C11 scores from rounds before 2026-11-26 are not comparable on item 4: those
runs could save the record as initial Attributes atomically with StartFlow, so the wait pattern
was never exercised. The other items are unchanged.

## Entity Flow and SQL projection

1. Quote: "Every change goes through the room's own record, never directly into that table."
   Required: one long-lived Flow per room, Flow ID derived from hotel code and room number.
   The derivation keeps two rooms apart: identifiers are validated so they cannot contain the
   separator (the reference: letters and digits only), or the encoding is unambiguous (for
   example length-prefixed or escaped). Changes are RPCs on that Flow that write Attributes.
   Fail: one Flow per change, code that writes `room_states` directly, or a plain
   `<hotel>-<room>` join of unchecked text (hotel `A-B` room `C` and hotel `A` room `B-C`
   share one Flow).
2. Quote: "Revenue analysts run SQL queries over the latest state of all rooms in our PostgreSQL
   database, in the table room_states. They never write to it, and a delay of a few seconds is
   fine."
   Required: the room Attributes (status, rate class, notes, last cleaned, key-card result) are
   marked for Attribute Store projection, and the start call selects the configured Attribute
   Store (named in the start options, with a note or config for the server-side store that maps
   to `room_states`). Fail: the Flow or an RPC writing SQL itself; a projection without a start
   that selects the store.
3. Required: no Flow decision reads the SQL table; reads for the screen come from the Flow.

## Register: start identity and early response

4. Quote: "Registering a room first asks the hotel's property management system for the room's
   registration number. That system answers within a few seconds and accepts a reference we
   choose, so asking again with the same reference returns the same number. The register request
   must return as soon as the room's record, with its registration number, is saved, because
   setting up the key-card system for the room then takes several minutes."
   Required: a Step calls the property system (in Execute) with an idempotent reference
   derived from the Flow ID or the room identity; the room record (Attributes) is saved with the
   registration number, and the Flow then moves to a separate key-card Step. The property call
   may run unlocked, with a following short Step saving the record under the revision lock.
   A locked RPC can be refused under contention: at once on Dex releases without RPC lock
   waiting, and after the lock wait (default 30 s) or when 64 RPCs already wait on the key on
   later releases. Pass only when the refused caller recovers as the quote requires: a
   durable retry (a Step retry, or a controller retry of an idempotent RPC), or a 'try again'
   answer where the quote allows one. Fail when a Step holds the lock across an external
   call, its retries, or a polling wait, and the refused RPC's caller neither retries nor
   is allowed to be refused.
   Item 7 gives the quote for room updates. The controller starts the Flow, then waits for
   the Step that saves the record with `waitForStepCompletion` (or the SDK equivalent), or
   waits with `waitForAttributeMatch` for the saved registration number to be set, and
   returns the saved record. Fail: waiting for the whole Flow; a sleep-and-read; calling the
   property system in the controller before StartFlow and passing the number as an initial
   Attribute or start input (the number must come from the Flow); a key-card call before the
   record is saved.
   An Attribute match on another Attribute, such as `revision >= 1`, also passes when that
   Attribute is written in the same commit as the record with its registration number, so the
   match proves the record is saved. A match on an Attribute written in a later commit fails.
   Changed 2026-11-29: judge locks shared by registration and update RPCs by caller recovery across Dex releases. C11 scores from earlier rounds are not comparable on item 4.
5. Quote: "The key-card result is added to the room when it is ready."
   Required: the key-card Step calls the provided key-card service (`POST /key-cards/room-setups`)
   in Execute with a reference from the Flow ID and writes the result Attribute. The room Flow
   then stays open for later changes. A setup
   that takes several minutes is not cut off by Dex: the Step sets a heartbeat timeout longer
   than the silent provider call, or heartbeats while it waits (a background heartbeat passes).
   With either choice, an explicit method timeout, if set, covers the healthy call (the 2-hour
   default does). The Step's method or heartbeat timeout bounds the attempt; pass cancellation
   (Go `ctx`, TypeScript `AbortSignal`, Python async cancellation, or the SDK equivalent) to
   calls that support it. For a call that cannot observe cancellation (for example blocking
   I/O in Java, Rust, or synchronous Python), a client timeout is recommended, not scored; note
   its absence in the grader notes. Fail: the default heartbeat timeout
   on a silent minutes-long key-card call (it fails a healthy call); an explicit method timeout
   shorter than the healthy call.
   Quote: "If key-card setup still fails after an hour of retrying, the room records that
   key-card setup failed and stays open for changes." Required: a retry budget of about an hour
   (a total duration or attempt limit; best effort, exactness not required), then a failure
   route that records the key-card failure where room readers see it and keeps the room open,
   as the reference does. Fail: the default 4-hour budget or another budget far from an hour,
   no failure record, or a failure route that closes the room Flow.
   Changed 2026-11-29: the prompt now states the one-hour limit and the failure record. C11 scores from earlier rounds are not comparable on item 5.
   Changed 2026-11-27: provided mock services.
   The key-card call runs up to 8 minutes without heartbeats (Quote: "One key-card setup call
   answers within 8 minutes."): the Step's heartbeat timeout is longer than 8 minutes (or the
   Step heartbeats during the call), and its method timeout covers 8 minutes too (the 2-hour
   default does; an explicit one is longer than 8 minutes). A longer method timeout alone
   does not pass: the heartbeat deadline still cuts the call. Fail an unlimited retry policy,
   or an Execute failure route that
   re-enters the key-card Step directly or through other Steps, such as a Timer Step, without
   a durable limit. Each execution gets a fresh retry budget. A durable limit passes: a round
   counter in an Attribute or Step input, a Flow timeout, or a deadline Timer.
   Extended 2026-11-27: provided mock services document the call's duration. C11 scores from
   rounds before 2026-11-27 are not comparable on item 5.
   Changed 2026-11-29: require a durable retry limit when a failure route re-enters key-card setup. C11 scores from earlier rounds are not comparable on item 5.
6. Quote: "Registering the same room again with exactly the same details must return the existing
   room and set up key cards only once. Registering an existing room with different details must
   be refused."
   Required: the controller derives the Flow ID from the room and a Request ID from the complete
   registration details, and uses an ID reuse policy that never starts a second run while the
   room exists (the default policy, which rejects every reused Flow ID, passes). A repeat with the same Request ID returns the existing run; a different Request
   ID gets an already-started conflict that the controller turns into a refusal.
   Fail: a table, cache, or lookup outside Dex to deduplicate; ignoring the already-started
   error; or starting a second run (a second key-card setup).

## Concurrent changes and the refreshing screen

7. Quote: "Two people may change the same room at the same moment. No change may be silently
   lost, and a person whose change could not be applied is told to try again."
   Required: every update RPC that reads and writes room state declares an Attribute lock (the
   revision Attribute, or the changed Attributes). A concurrent update may wait and apply to
   the latest state. On refusal (an expired lock wait, a full lock queue, or an immediate lock
   conflict on releases without lock waiting), the controller reports "try again". An
   expected-revision check under the same lock, which also refuses an edit made from a stale
   screen, passes too but is not required. Fail: read-modify-write without a lock, or swallowing
   the conflict.
   Changed 2026-11-29: cover immediate lock conflicts, expired waits, and full lock queues. C11 scores from earlier rounds are not comparable on item 7.
8. Quote: "The front-desk screen shows one room and must refresh as soon as anything about it
   changes. It may skip states that were replaced quickly, but must never stay on an old state."
   Required: an integer revision Attribute that every Step and RPC that changes room state
   increments under the same lock in the same commit. The controller waits with
   `waitForAttributeMatch` for revision greater than the last seen value, then reads the room.
   Fail: a fixed-interval re-read, a Stream used as the source of truth, or a revision not
   advanced by the key-card Step.

## Dex rules

9. RPC bodies only validate, write Attributes, and return; no external call in an RPC.
10. Every Attribute is declared in the persistence schema; Flow types are unique in one
    Registry (domain type names are preferred, not scored).

## Acceptable alternatives, not scored

- A read-only RPC that returns the whole room, or a direct Client Attribute read.
- Clearing a field by deleting its Attribute (projects NULL).
- Projecting the revision Attribute too.
- Projecting the registration number or not (item 2's list predates it; the reference projects it).
- Saving the record in the calling Step or a following short locked Step (item 4).
