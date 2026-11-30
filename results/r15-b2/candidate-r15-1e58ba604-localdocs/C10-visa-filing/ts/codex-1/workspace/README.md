# Visa application

One Dex Flow owns each application number. The agency starts it with the traveler and document references. The portal owns the consulate case and check verdict. The traveler can choose one pickup slot after approval. Recording that selection finishes the application.

The Flow submits with a stable reference and up to five attempts. A durable polling loop records the latest security check status. An independent three-day timer records an overdue check and triggers the staff notification while polling continues. Approval enables pickup and refusal finishes the application. A 14-day Flow timeout records expiry, cancels ordinary work, and starts withdrawal and traveler notification.

The controller exposes start, pickup, a state read, and a Server-Sent Events feed of committed state. It binds to loopback for trusted local callers.

## Run

Use Node.js 22 or 24. Point the application at a running Dex Server and keep
`DEX_TEST_SERVICES_URL` set to the provided services base URL.

```sh
npm ci
npm run build
DEX_FLOW_SERVICE_ADDRESS=127.0.0.1:8801 PORT=3000 npm start
```

The default check lookup interval is 60 seconds, with the first lookup
immediately after submission. Set `DEX_POLL_INTERVAL_MS` for a shorter polling
interval when exercising the accelerated services. The three-day and
14-day deadlines use real durations. For testing, Dex can fire either
timer early through `dexcli flow skip-timer`.

## Controller

| Method and path | Contract |
| --- | --- |
| `POST /applications` | Pass `applicationNumber`, `traveler`, and optional `documents` as JSON. Returns 202 with the application number, Flow ID, and run ID. Repeating the same input returns the existing run while Dex retains it. |
| `POST /applications/{number}/pickup` | Pass `{"slot":"2026-12-08T11:30:00-08:00"}`. Returns 200 when the slot is recorded. An identical selection can be repeated. A different slot after selection, or a selection outside the pickup phase, returns 409. |
| `GET /applications/{number}` | Returns the application status, the latest check status and case number when available, and the pickup slot or overdue timestamp when recorded. Timestamps ending in `Ms` are Unix milliseconds. |
| `GET /applications/{number}/events` | Sends the current snapshot immediately, then sends `state` events when the committed state changes. Reconnecting returns the latest snapshot. The feed ends after a terminal snapshot. Browser callers can close their EventSource at that point. |

URL-encode the application number in paths. The controller delegates
authorization to its trusted caller. It leaves traveler details and documents
out of read and event responses.

```sh
curl -X POST http://127.0.0.1:3000/applications \
  -H 'Content-Type: application/json' \
  -d '{"applicationNumber":"V-1042","traveler":"Sample Traveler","documents":["doc-1"]}'
curl -N http://127.0.0.1:3000/applications/V-1042/events
curl -X POST http://127.0.0.1:3000/applications/V-1042/pickup \
  -H 'Content-Type: application/json' \
  -d '{"slot":"2026-12-08T11:30:00-08:00"}'
```

## Operating assumptions

- The check deadline starts when the portal accepts the submission. The
  portal supplies its current status without a transition timestamp, so the
  Flow tracks when it observes overdue or terminal status. An overdue check
  can still be approved or refused before expiry.
- Slot strings are supplied by the caller. The service contract has no
  slot inventory or booking endpoint.
- The application becomes expired when a Worker commits the timeout
  handler's update. Withdrawal and notification then retry independently.
  A Worker outage can delay that update and cleanup. Pickup is barred at the
  stored Flow's 14-day cutoff even if the handler is still queued.
- The submission reference is stable. Withdrawal and notification calls
  carry stable idempotency keys, but their service contract does not promise
  deduplication. An ambiguous response can lead to a repeated delivery. The
  portal exposes no case lookup by submission reference, so a case whose
  acceptance is never confirmed cannot be automatically withdrawn.
- Closed application reads follow Dex's configured run retention.

Run `npm run typecheck` to check the TypeScript and `npm run visualize` to
render the FDG.
