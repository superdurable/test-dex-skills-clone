# Visa applications

Each application number owns one Dex Flow. Dex stores the application, the case
number, and the latest application and check statuses. The controller exposes
the public state without returning the traveler or documents.

- Submit with a stable portal reference. The submission Step permits five
  attempts. On exhaustion, record `submission failed` and notify staff.
- After acceptance, poll the portal every minute by default. A separate durable
  Timer marks `check overdue` three days after acceptance and starts the staff
  notice. Polling continues. The first observed terminal check result advances
  the application to pickup selection or closes it as `refused`.
- An approved traveler provides a slot identifier. The pickup RPC records the
  slot and completes the business process. The service contract supplies no
  slot inventory or booking API, so the identifier is assumed to be a slot
  offered to the traveler elsewhere.
- A 14-day Dex Flow timeout records `expired` for open applications and cancels
  normal processing. Withdrawal (when a case number exists) and traveler
  notification run as separate durable Steps. A completed pickup, refused
  check, or failed submission is already a terminal business outcome.
- The portal supplies no check transition timestamps. The overdue decision
  uses the results the agency has observed by the deadline. The state retains
  the overdue timestamp even if approval or refusal arrives later.

The portal guarantees deduplication by submission reference. The reference is
`visa-` followed by the lowercase SHA-256 hex digest of the UTF-8 application
number. The controller
also deduplicates identical starts for a retained Dex run and accepts repeated
pickup requests for the same slot. External withdrawal and notification
requests carry stable idempotency keys. The service contract does not guarantee
that those endpoints honor the keys, so a lost response can cause a repeated
request or notice. Unavailable withdrawal or notification endpoints are retried
for up to one day. If submission is accepted but the case number can never be
recovered by retrying the reference, the contract offers no withdrawal lookup
by reference. Dex schedules the deadlines durably, and an available Worker is
needed to record the outcomes and call the external services.

## Run locally

Use Node.js 24 and a reachable Dex server. The controller and Worker run in
one process. The controller is a loopback API for trusted local callers.

```sh
npm ci
npm run check
npm run build
DEX_SERVER_ADDRESS=127.0.0.1:8801 PORT=3000 npm start
```

Set `DEX_TEST_SERVICES_URL` in the environment to the URL supplied with the
task. `DEX_POLL_INTERVAL_SECONDS` defaults to 60. `DEX_BLOB_CACHE_DIR`
defaults to `.dex/blob-cache`. The build requires only npm dependencies.
`npm run check` also uses `dexcli` to validate the Flow graph.

## Controller API

| Method | Path | Result |
| --- | --- | --- |
| POST | `/applications` | Starts the Flow and returns a snapshot with HTTP 202. Send `application_number`, `traveler`, and optional string array `documents`. |
| GET | `/applications/{application_number}` | Returns the latest committed snapshot, including after closure while the Dex run is retained. |
| GET | `/applications/{application_number}/events` | Emits the current snapshot immediately, then sends `application` events with complete snapshots. The `end` event ends the subscription. Reconnect to read the latest snapshot again. |
| POST | `/applications/{application_number}/pickup-slot` | Records a slot after approval. Send `{"slot":"slot-id"}`. A successful response includes the completed application. |

Send JSON write requests with `Content-Type: application/json`. URL-encode
the application number in paths. A conflicting start or pickup returns
HTTP 409. On HTTP 503, retry the same request.

```sh
curl -sS -X POST http://127.0.0.1:3000/applications \
  -H 'Content-Type: application/json' \
  -d '{"application_number":"VISA-42","traveler":"Example Traveler","documents":["passport.pdf"]}'
curl -sS -N http://127.0.0.1:3000/applications/VISA-42/events
# Once the snapshot has status "awaiting pickup slot"
curl -sS -X POST http://127.0.0.1:3000/applications/VISA-42/pickup-slot \
  -H 'Content-Type: application/json' -d '{"slot":"2026-12-01T10:00:00Z"}'
curl -sS http://127.0.0.1:3000/applications/VISA-42
```
