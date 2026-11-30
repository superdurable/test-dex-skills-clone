# Visa application workflow

One Dex Flow owns each application number. It submits using a stable portal reference, polls the consulate with Dex Timers, and records portal status in durable state. It escalates a pending check after three days and continues checking while the case is open. A refused check closes the application. An approved check opens pickup selection, and recording the slot completes the application. A 14-day Dex Flow timeout records expiry and starts withdrawal and traveler notification.

The controller starts applications, accepts pickup selections, and exposes current and live state to callers.

## Run

Install with `npm ci` on Node.js 22 or 24. Set `DEX_TEST_SERVICES_URL` to the provided services base URL and connect the app to a running Dex Server.

```sh
npm run build
DEX_SERVER_ADDRESS=127.0.0.1:8801 PORT=3000 npm start
```

The controller listens on loopback. `DEX_BLOB_CACHE_DIR` defaults to `.local/blob-cache`. The Dex Server owns durable application state. With `dexcli` installed, `npm run check` compiles the code and validates the Flow Definition Graph.

## Controller

| Method and path | Input and result |
| --- | --- |
| `POST /applications` | JSON with `applicationNumber`, `traveler`, and optional `documents` (an array of strings). Returns HTTP 202 with the Flow ID and run ID. The same application can be resubmitted to this endpoint to recover the run ID. Changing the payload for an existing number returns HTTP 409. |
| `GET /applications/{applicationNumber}` | Returns the current state, including `checkStatus` once a case exists. Times are Unix milliseconds. |
| `GET /applications/{applicationNumber}/events` | Server-Sent Events. Each connection receives the current snapshot, then newer committed snapshots as `state` events. The receiver can close its EventSource on the `end` event. Reconnecting reads the latest snapshot. |
| `POST /applications/{applicationNumber}/pickup` | JSON such as `{"slot":"2026-12-08T10:00:00Z"}`. Returns HTTP 202 when queued, HTTP 200 when that slot was already recorded, and HTTP 409 if pickup is unavailable. Read or subscribe to state to confirm completion. |

URL-encode application numbers in paths. Treat the controller as a loopback integration endpoint. It assumes its caller has authorized the traveler or staff action.

## Business assumptions

- An application number identifies one application. The portal submission reference is the Dex Flow ID derived from that number.
- The three-day clock starts when the portal returns a case number. The Worker checks immediately, then every minute with an additional lookup at the three-day cutoff. The portal provides current status only, so the cutoff uses the status returned by that lookup. Staff receive an overdue alert once the Flow records the escalation. Late approval or refusal can supersede the overdue status, and the escalation timestamp remains in state.
- Recording the first pickup selection completes the application. The slot is a nonempty value chosen by the traveler. The service contract provides no slot inventory.
- The 14-day timeout starts with the application. It records expiry, cancels outstanding workflow work, then withdraws the case if one was recorded and notifies the traveler. A Worker must be available to run expiry cleanup. The portal offers no lookup by submission reference, so withdrawal needs a recorded case number. The application sends stable idempotency keys on cleanup and notification calls. Only submission deduplication is guaranteed by the service contract, so replay can repeat a notification.
