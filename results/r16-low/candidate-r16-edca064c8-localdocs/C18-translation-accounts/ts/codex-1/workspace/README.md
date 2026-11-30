# Durable translation service

A submission is acknowledged once Dex has stored it. Its Flow is responsible for
starting a separate translation job under the customer's translation number.
The job keeps trying its assigned account on durable timers. The account Flow
serializes intake decisions, keeps a bounded FIFO waiting list, and watches
every granted slot until its job settles.

Closing an intake withdraws the waiting list and drains granted slots. Those
waiting documents remain in Dex and rejoin intake when a fresh submission opens
the next run. Retrying a translation uses the same translation number and
vendor reference. Stop prevents future vendor attempts and lets an in-flight
request settle before its slot can be reused.

## Run locally

Use Node.js 24 and a running Dex server. In a separate terminal, if you need
your own development server, choose free ports and a dedicated state directory.

```sh
dexcli dev --dex-port 18801 --web-port 18802 --zd-data-dir "$PWD/.dex-dev" --open=false --connectors-mcp=false
```

```sh
npm ci
npm run build
DEX_SERVER_ADDRESS=127.0.0.1:18801 PORT=3000 npm start
```

The application reads `DEX_TEST_SERVICES_URL` from the environment. The
controller listens on loopback and starts after the Dex Worker registers.
Use the same Dex server and its persistent state when restarting the app.
Optional settings include `DEX_BLOB_CACHE_DIR` (default
`.dex-translation-cache`), `DEX_WORKER_SLOTS` (default 128), and
`TRANSLATION_POLL_SECONDS` (default 2). The default Dex address is
`127.0.0.1:8801`.

## Controller

| Method and path | Result |
| --- | --- |
| `GET /health` | Controller readiness |
| `POST /submissions` | A durable submission number, translation number, and assigned account |
| `GET /submissions/{submission_number}` | Submitted fields and handoff status |
| `GET /translations/{translation_number}` | Current run ID, translation phase, stop flag, and any vendor result |
| `POST /translations/{translation_number}/stop` | Requests a stop for the current run |
| `POST /translations/{translation_number}/retry` | Queues a fresh run of a failed or stopped translation under the same number |
| `GET /accounts` | Intake mode and waiting and running counts for all four accounts |
| `GET /accounts/{account}` | Intake mode and counts for one account |
| `POST /accounts/{account}/close` | Closes admission and starts draining that intake |

```sh
curl -X POST http://127.0.0.1:3000/submissions \
  -H 'Content-Type: application/json' \
  -H 'Idempotency-Key: customer-42-contract-2026-11-29' \
  -d '{"customer_id":"customer-42","document_name":"contract.txt","target_language":"de"}'
```

The optional idempotency key identifies one submission. Repeating it with the
same fields returns the same numbers while Dex retains the submission.
Translation lookup becomes available after the durable handoff starts the job.

## Intake and stop semantics

- Accounts are named `account-1` through `account-4`. The app hashes the exact
  customer ID to one of those four accounts. The app stores that assignment
  with the submission and reuses it on retries.
- A running count includes granted slots until the translation settles.
  Admission grants up to 25 slots under one Dex lock. An account keeps up to
  500 waiting documents in FIFO order by admission. Refused documents stay
  in their own job flows and reoffer on durable timers.
- Close stops granting slots as soon as it commits. Previously granted work
  settles and waiting documents stay in their job flows for the next intake.
  A job submitted after the close request can open that intake once the old
  run has drained. A retry requested after the close also counts as fresh work.
- The vendor offers no cancel endpoint. An active stop sets `stopRequested`
  immediately and suppresses further vendor attempts. In-flight work can
  still finish at the vendor. The app keeps the slot through the six-hour
  bound when transport failure makes an outcome uncertain.
- Dex's closed-run retention controls how long completed and stopped jobs
  remain available for lookup and how long the last closed intake's cutoff is
  remembered. Configure retention for your lookup and shutdown needs.
  Pending and refused jobs stay open across restarts and across retention of
  earlier closed runs.

`npm run visualize` generates and checks the three Flow Definition Graphs
using the installed `dexcli`.
