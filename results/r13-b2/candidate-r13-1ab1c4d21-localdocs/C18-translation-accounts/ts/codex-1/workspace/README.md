# Dex translation service

Each submission starts an independently addressable TranslationJobFlow. Dex saves
the document metadata and returns both numbers before the job asks its account
for a place. A refused job waits on a durable timer and offers itself again.

Each of the four VendorAccountFlows owns its waiting list and active permits.
One short lock serializes admission, release, and close. The account counts a
committed permit as running. Closing blocks new permits and lets existing
permit holders settle. Previously queued jobs stay parked while closed. The
next offer from outside that queue, including a refused job's retry, reopens
the intake. The account record stays available when intake is closed.

The job keeps its vendor reference across retries and restarts. Stopping a
waiting job withdraws it. Stopping a running job lets the in-flight vendor call
settle, since the provided API has no cancellation operation. Job records stay
addressable after completion for lookup and operator retry.

## Run locally

Use Node.js 22 or 24, a compatible Dex Server, and the provided vendor URL in
`DEX_TEST_SERVICES_URL`.

```sh
npm ci
npm run check
DEX_SERVER_ADDRESS=127.0.0.1:8801 PORT=8080 npm start
```

`npm run check` builds the TypeScript and validates both Flow definitions with
`dexcli visualize`. Use `npm run build` when you only need the controller and
Worker. The HTTP controller binds to loopback. `PORT=0` requests a free port
and startup logs the selected address. For an existing Dex Server, use its
address. To start a local Dex Server, choose free ports and a dedicated state
directory. Keep the same state directory across Server restarts.

```sh
dexcli dev --dex-port 18801 --web-port 18802 --zd-data-dir "$PWD/.local/dex-data" --open=false --connectors-mcp=false
DEX_SERVER_ADDRESS=127.0.0.1:18801 PORT=0 npm start
```

The controller starts the Worker and initializes the four account records
idempotently. `DEX_BLOB_CACHE_DIR` defaults to `.local/blob-cache`. The cache
can be replaced on a Worker restart. The Dex Server holds the durable state.

## Controller

| Method | Path | Result |
| --- | --- | --- |
| POST | `/submissions` | Accepts a JSON document request and returns HTTP 202 with the submission number, translation number, and account. |
| GET | `/submissions/{submission_number}` | Reads the job using the customer's submission number. |
| GET | `/translations/{translation_number}` | Reads document metadata, status, attempt number, and vendor result or failure when available. |
| POST | `/translations/{translation_number}/stop` | Requests a stop. Waiting work is withdrawn on its next durable wakeup. |
| POST | `/translations/{translation_number}/retry` | Requeues a failed or stopped job under the same translation number. |
| GET | `/accounts` | Returns intake, waiting count, and running count for all four accounts. |
| GET | `/accounts/{account}` | Reads one account's committed counts and intake state. |
| POST | `/accounts/{account}/close` | Stops new permits and returns the committed intake state. |

A submission body contains `customer_id`, `document_name`, and
`target_language`. For example:

```sh
curl -X POST http://127.0.0.1:8080/submissions \
  -H 'Content-Type: application/json' \
  -H 'Idempotency-Key: order-42-document-1' \
  -d '{"customer_id":"order-42","document_name":"brief.pdf","target_language":"de"}'
```

Reuse the same `Idempotency-Key` and payload when resending a submission after
a lost HTTP response. The stop, retry, and close endpoints also accept a key
for request replay within Dex's RPC deduplication window. Missing records
return HTTP 404 and ineligible actions return HTTP 409.

Customer IDs are case-sensitive and hash deterministically to `account-1`
through `account-4`. Waiting counts cover the account's admitted queue.
Refused submissions keep their own durable state while they retry outside
that queue. When an ambiguous vendor failure exhausts automatic retries, its
permit stays reserved for the six-hour vendor bound before the job settles.
