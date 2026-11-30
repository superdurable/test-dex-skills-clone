# Document translation

The controller starts a durable `TranslationSubmission` per document. It returns
a submission number as soon as Dex stores the request. The submission offers its
ticket to the customer's `VendorAccount`. If admission is refused or temporarily
unavailable, a Dex timer schedules another offer.

Each account owns a FIFO waiting list and a set of execution reservations. A
single Attribute lock serializes enqueue, dispatch, release, and close. Reserving
a slot is the start boundary for intake. A reserved ticket starts a top-level
`DocumentTranslation` whose Dex Flow ID is the translation number. The account
holds its slot until it reconciles the specific translation run.

Closing parks the waiting list and stops dispatch. Once the reserved jobs
finish, the intake is closed and has no active dispatch work. A new submission
made after the close request can reopen the intake once it is closed. Older
submissions keep their places or keep offering if the account previously refused
them. The account Flow stays available as the durable record of the parked
queue.

A translation uses its number as the vendor reference, including across
operator retries. Stop is immediate before the call is committed to run. A
stop during a vendor call marks the job as stopping while the account continues
to hold the slot. The provided vendor has no cancellation operation. An
unconfirmed call holds its slot through the vendor's documented response window.

## Run locally

Use Node.js 22 or 24 and a Dex Server compatible with the pinned SDK. In two
terminals, run the following from this directory. Pick unused ports and a
dedicated state directory if another Dex server is already running.

```sh
mkdir -p .local
dexcli dev --dex-port 18801 --web-port 18802 --zd-data-dir "$PWD/.local/dex" --open=false --connectors-mcp=false
```

```sh
npm ci
npm run build
DEX_SERVER_ADDRESS=127.0.0.1:18801 PORT=18080 npm start
```

Export `DEX_TEST_SERVICES_URL` in the controller's environment. Keep Dex's state
directory across restarts. The controller binds to loopback and starts one Dex
Worker. The HTTP API assumes trusted callers. It has no authentication layer.

## HTTP controller

| Method | Path | Result |
| --- | --- | --- |
| POST | `/submissions` | Accepts JSON with `customerId`, `documentName`, and `targetLanguage`. Returns HTTP 202 with `submissionNumber`, `translationNumber`, and `account`. Optionally repeat the same request with the same `Idempotency-Key` header to get the original numbers. |
| GET | `/submissions/{submissionNumber}` | Reports whether the account has admitted the submission. |
| GET | `/translations/{translationNumber}` | Reports the current job status or the submission's waiting status. Includes the Dex run ID and vendor result when available. |
| POST | `/translations/{translationNumber}/stop` | Records a stop request for the running job. |
| POST | `/translations/{translationNumber}/retry` | Requests a new run of a failed or stopped job through the same account limits and returns its `intakeRequestId`. |
| GET | `/intake-requests/{intakeRequestId}` | Reports retry admission status. |
| GET | `/accounts` | Lists all four accounts with their intake status and waiting and running counts. |
| GET | `/accounts/{account}` | Reads one account. |
| POST | `/accounts/{account}/close` | Closes intake and returns its current `draining` or `closed` status. |

```sh
curl -sS http://127.0.0.1:18080/submissions \
  -H 'Content-Type: application/json' \
  -H 'Idempotency-Key: example-submission-1' \
  -d '{"customerId":"customer-42","documentName":"proposal.pdf","targetLanguage":"de"}'
curl -sS http://127.0.0.1:18080/accounts
```

## Operating assumptions

- Accounts are named `account-1` through `account-4`. The customer ID is
  case-sensitive and maps to an account by SHA-256. Keep the account set and
  mapping stable to preserve glossary affinity.
- The translation job begins at dispatch. A submission number is available
  before a job can be stopped or retried. The running count includes reserved
  slots and stopping jobs until reconciliation releases them.
- Waiting capacity is per account. Submissions still awaiting admission sit in
  their own durable Dex flows. Ordering is FIFO among admitted documents that
  can take a slot.
- Completed and failed records follow the Dex Server's terminal-run retention
  configuration. Set it to the lookup, retry, and API idempotency window your
  operators require. Parked waiting tickets live in the active account record.
