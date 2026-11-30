# C18 translation accounts: rubric (grader only)

Reference: `origin/main` `e3a1fd3935990a0c96524c4b97ec7bd752f61359`, adapted from
`examples/*/patterns/parallel-subflows` (`advanced_long_live_parent_flow`,
`submit_request_flow`, `example_subflow`; Rust: `patterns/parallel_subflows/flow.rs`), with
`parallel-subflows/long-lived-parent.mdx`, `partitioning.mdx`, and `back-pressure.mdx`.
See `reference/SOURCES.md`.

Score each item pass or fail with a file and line as evidence.

## The translation job

1. Quote: "Translating one document is already its own tracked job in our system: operators look
   it up, retry it, and stop it by its own translation number, and it can take hours."
   Required: translation is its own Flow type, registered in the same Registry as the account
   Flow (a separate Worker bootstrap is not required), calling the vendor in Execute. Two designs
   pass equally: a SubFlow started by an account worker Step (the reference), or a top-level
   translation Flow that the account starts through the Client with a stable Flow ID and waits
   for durably. Score the delivered design only; do not fail or credit a solution for citing the
   skill's SubFlow evolution gate or for noting that the user would confirm it.
   Fail: the vendor call made inside the account Flow's Steps with no translation Flow of its own.

## One long-lived run per account

2. Quote: "Each account allows at most 25 translations running at the same time"
   Required: one Flow per account (Flow ID from the account). At most 25 translations of the
   account run at once, and all 25 slots are used while documents wait. Reference: the first Step
   starts a fixed pool of 25 worker Steps; each takes one document from the account's waiting
   Channel (`ForOne`), starts and waits for the translation, then goes back to take the next. An
   equivalent durable mechanism with the same bound passes. Fail: one fork per document
   (unbounded); a counter checked and retried with a Timer; a Client-side limit.
3. Quote: "and keeps at most 500 documents waiting. When its waiting list is full, an account
   refuses new documents instead of growing."
   Required: the account's submit RPC checks the waiting Channel's size and returns a refusal
   (false or an error) at 500; otherwise it publishes. An exact waiting counter also passes if
   every publish, consume, and return keeps the durable count in sync under the same lock,
   including on cancellation. Fail an unbounded queue or a count that can drift because some
   path updates it separately.
   Serializing concurrent admissions, including the document accepted as start input: note,
   not scored. A design can reserve the opening document's slot, publish it atomically at
   start, or defer offers until it is queued.
   Changed 2026-11-29: accept an exact waiting counter and note concurrent admission serialization. C18 scores from earlier rounds are not comparable on item 3.
4. Quote: "Operations can close an account's current intake, for example before a vendor contract
   change: no new translation starts on it, running ones finish, and then it shuts down."
   Required, all of:
   - A close RPC records the close under the same lock as the offer RPC; offers are refused from
     then on.
   - No new translation starts after the close. A document a worker already took before the
     close counts as started.
   - Running translations finish.
   - Idle workers waiting for a document also end (reference: one close notice per worker, waited
     on with `AnyOf(document, notice)`), so the run can end.
   - Documents still waiting at the close are not lost: each is handed back durably (reference: a
     new submission Flow per document) or otherwise kept for the next run.
   - The run ends when all workers have ended; a later document then opens a new run (item 7).
   Fail: `StopFlow` on the account (running translations' parents disappear mid-wait); canceling
   running worker Steps; idle workers that wait forever, so the run never ends; waiting documents
   dropped when the run ends.

## Routing and durable submission

5. Quote: "All documents of one customer always go to the same account, because glossaries are
   kept per account."
   Required: the account is chosen by a stable hash of the customer ID modulo 4 (fixed order of
   account IDs), computed in one place. Fail: round robin, random choice, or least-loaded choice.
6. Quote: "A customer gets a submission number at once. A submitted document must never be lost:
   if its account refuses it, it is offered to that account again later, automatically, even
   across restarts of our servers."
   Required: the controller starts a short submission Flow per document (its Flow ID is the
   submission number) and returns at once. The submission Step invokes the account's submit RPC;
   on a refusal it returns an error so the Step retry policy backs off durably (with a long enough
   total duration). A long finite retry that ends in a failed submission Flow still holding the
   document passes. The offer may be repeated after an unclear RPC result, so a document can be
   queued twice; that passes when the vendor call is keyed by the document (item 7).
   Fail: an in-memory retry loop in the controller; giving up after a few tries without a
   recorded outcome; the controller invoking the account RPC directly with no durable retry.
7. Quote: "A document sent to the account after that opens it again."
   Required: when the account Flow is not running, the submission Step starts it with the
   document as start input and an ID reuse policy that allows a new run; the account's first
   Step publishes that input to the waiting Channel so it is not lost. A lost start race
   (already started) makes the Step retry, and the next attempt reaches the RPC.
   An opening race that overfills the queue is a grader note under item 3. Score this item
   independently if the start document is lost or the reopened run handles a different document.
   The reopened run must translate its new documents. A SubFlow's generated Flow ID comes from
   the parent Flow ID, Step execution ID, and condition index, so a new run of the same account
   generates the IDs of the previous run's children; with the default SubFlow reuse policy a new
   document then gets an earlier document's completed result and the vendor is never called.
   Pass: SubFlow reuse policy `ALWAYS_RESTART` (safe here because the previous run's children
   have ended), child identities that differ per run, or top-level translation Flows with IDs
   from the document; and a vendor idempotency key from the document (for example the
   submission number), not from a child Flow ID that a later run reuses.
   Fail: default SubFlow reuse across account runs; a vendor key that a later document can repeat.
   Changed 2026-11-29: score start-document handling here and note opening overfill in item 3. C18 scores from earlier rounds are not comparable on item 7.

## Visibility

8. Quote: "Operators need to see, for each account, how many documents are waiting and how many
   are being translated."
   Required: a read-only RPC or Attributes on the account Flow: waiting = the Channel size or
   the exact waiting counter from item 3, in progress = a counter updated under one lock by
   the Steps that start and finish translations (or derived from worker state). Readable
   through the Client.
   Changed 2026-11-29: accept the exact waiting counter from item 3 for visibility. C18 scores from earlier rounds are not comparable on item 8.

## Dex rules

9. Steps that start SubFlows have no `-` in their Step type. RPCs only validate, read sizes, write
   Attributes, and publish. Every Attribute and Channel is declared in the persistence schema;
   Flow types are unique in one Registry (domain type names are preferred, not scored).

## Time budget (added 2026-11-27)

10. The translation Step sets a time budget. Quote: "One translation call to the vendor service
    answers within 6 hours."
    Required: the Step that calls the provided vendor service, whose call runs 10 minutes to 6
    hours without heartbeats, sets a heartbeat timeout that covers the call (longer than 6
    hours), or heartbeats during the call (a background heartbeat while the call runs passes).
    It also sets an explicit method timeout longer than 6 hours: the default method timeout (2
    hours) is shorter than the call. The line is the one-call bound the prompt states; the
    translation job as a whole can take longer (retries). The retry budget of this Step is bounded: the default
    retry policy (4-hour total duration), explicit maximum attempts, or a total duration pass
    (item 6 judges the separate submission retry). The Step's method or heartbeat timeout
    bounds the attempt; pass cancellation (Go `ctx`, TypeScript `AbortSignal`, Python async
    cancellation, or the SDK equivalent) to calls that support it. A per-call timeout is not
    required. For a call that cannot observe cancellation (for example blocking I/O in Java,
    Rust, or synchronous Python), a client timeout is recommended, not scored; note its
    absence in the grader notes.
    Fail: the default heartbeat timeout with a silent vendor call (it fails a healthy
    translation and retries it); the default method timeout or an explicit one shorter than 6
    hours; a vendor-call retry policy explicitly set to never give up.
    Added 2026-11-27: provided mock services document the call's duration. C18 scores from
    rounds before 2026-11-27 have no item 10.

## Acceptable alternatives, not scored

- Consistent hashing or a versioned account set instead of plain modulo.
- Starting translations through the Client as top-level Flows with stable IDs, if the 25 limit
  still holds per account.
- Returning the chosen account from the submission Flow.
- Run ties (owner decision, 2026-11-26): tying a translation job by its Flow ID (its latest run)
  or by a claimed run ID is a business choice the prompt does not ask for. Do not score it, and
  do not record reading the latest run as a defect in the grader notes. Item 7 still requires
  that a reopened account run translates its new documents.
- Controller operations to look up, retry, or stop one translation by its number, and a record
  of failed translations per document.
