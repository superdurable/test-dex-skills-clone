# Regional budget revision

One Dex run owns a round for the shared regional sheet. The start step fans out
department checks and seeds a one-message channel. A passed check competes for
that message immediately. Its branch holds the token across opening, computing,
and saving, including stage retries. Saving, withdrawing, or exhausting a
spreadsheet stage returns the token and records a terminal outcome in the same
Dex commit. An approval failure records an outcome without entering the
spreadsheet sequence. The report waits for every branch and preserves input
order. Progress and the final report are stored in Dex.

## Run locally

Use Node.js 22 or 24 and a running Dex Server. Set `DEX_TEST_SERVICES_URL` in
the worker environment to the provided service base URL.

```sh
npm ci
npm run build
export DEX_SERVER_ADDRESS=127.0.0.1:8801
npm run worker
```

In another terminal with the same Dex address, use the controller.

```sh
npm run round -- start adjustments.json 2026-Q4
npm run round -- status <run-id>
npm run round -- wait <run-id>
npm run round -- report <run-id>
```

The input file is a JSON array, for example
`[{"department":"Marketing","amount_usd":1250},{"department":"Support","amount_usd":-500}]`.
The controller emits formatted JSON. `start` returns the run ID. Its optional
request ID (shown as `2026-Q4`) makes retries of the same submission attach to the
same run while it is the latest. Reuse that ID only for the same submission and
keep the returned run ID. `status` and `report` default to the latest run when
called without an ID. `report` reads a finished report, and `wait` waits for
completion and prints it. These reads work during the server's run retention
period. To save a copy for quarterly records, use
`node dist/controller.js report <run-id> > budget-report.json`.

With `dexcli` installed, `npm run verify` type-checks and builds the application
and validates the Flow definition.

## Assumptions

The deployment owns one shared regional sheet and admits one active round at a
time. Department names are unique within a round. Amounts are signed USD
values. An empty list produces an empty report. An approval failure has null
application timestamps because it never enters the spreadsheet sequence.
Spreadsheet application starts when the branch takes exclusive access.
Timestamps are UTC.

The default Dex limit of 1,000 active steps permits up to 999 adjustments plus
the report step in one run. Provision aggregate worker capacity for the full
round. `DEX_WORKER_CONCURRENCY` sets the worker's slot ceiling (default 1,000,
subject to the server's worker cap).

The service contract documents that 503 responses leave the sheet unchanged.
It supplies neither idempotency nor a way to look up or reconcile a request
whose response was lost. A transport failure or worker crash after the provider
accepts a mutation therefore leaves its effect uncertain. Dex retries the stage
in that case, and exactly-once external effects require support from the
spreadsheet service.
