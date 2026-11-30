# Marking sessions

A TypeScript Dex application with two top-level flows. `SessionFlow` owns admission, a FIFO channel and ten grading slots. `GradingFlow` owns the independently addressable scoring job and its result. The scoring service is a fixed-result function; no external service or UI is required. The included line-oriented controller is a local trusted boundary, not an authenticated network service.

## Run

Use Node 24, npm, and a compatible `dexcli` (verified with SDK 1.45.16 and dexcli 1.48.0):

```sh
npm ci
npm run build
npm run visualize
dexcli dev --open=false --flow-rendering-dir definitions --zd-data-dir .dex-data
```

In a second terminal, set `DEX_ADDRESS` to the Dex Server address printed by `dexcli dev` and run `npm start`. The process starts a worker and reads one JSON command per line; each line produces one JSON response. For example:

```json
{"action":"start","sessionNumber":"S1","sheets":[{"gradingNumber":"G1","sheet":"scan-reference"}]}
{"action":"submit","sessionNumber":"S1","sheet":{"gradingNumber":"G2","sheet":"another-scan"}}
{"action":"session","sessionNumber":"S1"}
{"action":"grading","gradingNumber":"G1"}
{"action":"regrade","sessionNumber":"S1","requestId":"regrade-1","sheet":{"gradingNumber":"G1","sheet":"scan-reference"}}
```

`submit` returns `accepted`, `full`, `retry`, `conflict`, or `ended`. A full or retry response means the station should try later. Repeating an accepted submission with the same grading number and sheet while the session is open returns `accepted` without adding a second job; a different sheet with that number returns `conflict`. Once closed, submissions return `ended`. Transport failures are not proof of acceptance: retry with the same sheet. A start returns its Dex run ID. A regrade returns a new run ID for the same grading number, using the supplied unique request ID to make a retry safe. Read grading state after the regrade completes to see the latest result.

## Design and assumptions

- Session numbers and grading numbers are globally unique and never assigned to another session. The initial batch contains 1–2,000 unique grading numbers. A sheet value is a small scan reference, not the scanned image itself. Session and grading IDs encode the business numbers. Starts disallow reuse; regrades explicitly reuse the grading ID only after the previous run closes.
- A grading number identifies one immutable sheet. Regrades are allowed after the original session has completed, with the same sheet and a new request ID. Regrades are separate from that ended session's counts and are not subject to its session license. The controller verifies membership and sheet value against the session. This is a deliberate policy for this example; if regrades must run during a session or share its license after closure, they need to be admitted by a durable session-level scheduler.
- The session initializes its first batch before accepting subsequent submissions. Before initialization, submit returns `retry`. A lock serializes admission and count transitions. The waiting count includes accepted sheets claimed from the channel but not yet recorded as active. The ten slot loops ensure no more than ten original grading jobs are active. The closing step holds the same count lock and uses Dex's atomic `forceCompleteIfChannelsEmpty` so a committed late publication is drained rather than lost. The result is retained in Attributes for reads after completion.
- A grading slot starts a top-level grading flow with a stable request ID and waits for its terminal state. The stub immediately returns score 75. The step has a one-hour-plus time budget, and the parent records heartbeats while waiting. A real scoring service must implement idempotency using the grading identity, bounded calls and recovery of uncertain outcomes. An unexpectedly failed or externally stopped child is not counted as graded; the slot retries and ultimately requires operator recovery. Directly stopping jobs or editing state is outside this controller's contract.
- Accepted sheet identities are kept in a keyed Dex AttributeMap for retry deduplication; counts are in one locked Attribute. The local example retains runs and sheet references according to the Dex server's retention configuration. It has no separate database, connectors, or credentials. Authentication and authorization are the hosting boundary's responsibility.

The immediate fixed scorer makes it difficult to observe long-lived active and full queues in an ordinary manual run. The live smoke check covered start, terminal counts, lookup, regrade start and late rejection. It did not establish the full-queue, 10-way concurrency, simultaneous close/admission, worker-restart, or child-failure cases; verify those against a controllable scoring service and a real Dex Server before production.
