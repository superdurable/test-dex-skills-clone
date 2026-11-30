# Parking meter treasury sync

One durable Dex Flow owns each agreement. The first export is due six hours after Dex starts the agreement. A scheduler races a Dex Timer with an operator override. Each slot uses its scheduled time as the anchor for the next slot. An override uses the time Dex's Worker accepts it. Booking Steps run independently of the scheduler.

A booking uses a stable reference derived from the agreement ID and export number. A separate Step reads and checkpoints the meter total so retries use the same amount. Three confirmed rejections put that export in the operator's queue. Manual retry starts a fresh round with the same reference and amount. Other exports keep running. The agreement completes when all slots have been assigned and every export is booked or skipped.

The meter service defines periods by export number. Skipping consumes that period without booking it or rolling it into the next export. At the scheduled deadline the slot belongs to the timer unless Dex already admitted an override. Each operator command targets the displayed export number and, for a failed export, its displayed failure round.

## Run locally

Use Node.js 24, the released SDK pinned in `package-lock.json`, and a Dex server.
Point the application at the Dex gRPC address and set `DEX_TEST_SERVICES_URL`
to the provided service URL. The controller and Dex Worker run in one process.

```sh
npm ci
npm run build
DEX_SERVER_ADDRESS=127.0.0.1:8801 PORT=3000 npm start
```

`PORT` defaults to 3000. Use `PORT=0` to let the OS choose a free controller port.
The controller listens on loopback. `DEX_BLOB_CACHE_DIR` defaults to
`.dex/blob-cache`. Run `npm run verify:source` with `dexcli` available to compile
and generate the Flow definition graph.

## Controller

Send JSON to `http://127.0.0.1:3000`. Each agreement ID identifies exactly one
agreement and is also the ID used for the meter and ledger requests.

| Method | Path | JSON body |
| --- | --- | --- |
| POST | `/agreements/{id}` | `{"totalExports":360}` |
| GET | `/agreements/{id}` | |
| POST | `/agreements/{id}/run-now` | `{"exportNumber":1}` |
| POST | `/agreements/{id}/skip-next` | `{"exportNumber":1}` |
| POST | `/agreements/{id}/failures/{exportNumber}/retry` | `{"round":1}` |
| POST | `/agreements/{id}/failures/{exportNumber}/skip` | `{"round":1}` |

`GET` shows the current status, the next scheduled export, and the booked,
skipped, and done counts. The done count includes booked and skipped exports.
`failedExports` shows each failure's export number, reason, and decision round.
Once every slot has been assigned, the status is `draining` until all assigned
exports settle. The completed snapshot is readable while Dex retains the run.

Mutations return HTTP 202 on acceptance. Read state for booking and completion
progress. A stale slot number or failure round returns HTTP 409. Repeating a
start with the same ID and count returns the same run while Dex retains it.
For operator actions, send the same optional `Idempotency-Key` and request
body when repeating a request whose response was lost.

A confirmed ledger rejection permits either retry or skip. If infrastructure
fails and the ledger outcome is unknown, the controller shows
`booking-unconfirmed`. Retry uses the same reference to reconcile whether
the ledger already booked the export.
