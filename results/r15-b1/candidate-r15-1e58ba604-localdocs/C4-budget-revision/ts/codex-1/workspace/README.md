# Regional budget revisions

A Finance operator starts a quarterly round with a JSON list of adjustments.
Finance can read progress and retrieve the completed report using the CLI. The
provided approval and spreadsheet services are called directly over HTTP.

## Process

One Dex run handles a round. All rounds for the shared spreadsheet use the same
Flow ID, so Dex admits only one active round at a time. Keep the Run ID returned
at start to read that round later.

The start Step fans out one approval Step per department. Approval Steps publish
their results to a durable Channel in completion order. One consumer takes these
results. When an approval passes, that consumer records the application start and
moves through open, compute, and save before taking another result. Each provider
stage has its own two-attempt Dex retry policy and a recovery route. An obsolete
compute completes the department as withdrawn. A terminal adjustment frees the
consumer to take the next result. The consumer completes the round after it has
recorded every outcome in a durable Attribute.

## Run locally

Use Node.js 24, the locked npm dependencies, and a Dex Server reachable from the
Worker and controller. The application uses the released
`@superdurable/dex` 1.45.16 package. The local verification Server reported
protocols 1–7.

```sh
npm ci
npm run check
```

`npm run check` validates the FDG 2.0 graph and compiles the TypeScript.
Set `DEX_SERVER_ADDRESS` to the Dex gRPC address in both shells. In the Worker
shell, keep the supplied `DEX_TEST_SERVICES_URL` set, then run:

```sh
node dist/worker.js
```

In a second shell, use a file with the following shape:

```json
[
  { "department": "Marketing", "amount_usd": 2500 },
  { "department": "Operations", "amount_usd": -1000 }
]
```

```sh
node dist/controller.js start 2026-Q4 adjustments.json
node dist/controller.js state
node dist/controller.js report RUN_ID
```

`state` and `report` default to the latest round and accept an explicit Run ID.
`report` returns the final JSON only after the round completes. A retained
historical report can be read while a newer round runs. Keep a Worker connected
for report and state reads. The start request is replay-safe for the same
quarter and ordered adjustment list while it is the latest run.

## Assumptions and limits

- Finance submits one list each quarter. The Flow ID excludes overlapping rounds
  through Dex. The quarter label identifies the report.
- Department names are unique within a round. An empty list completes with an
  empty report. The default Dex active-Step limit leaves room for 999 approval
  Steps and the spreadsheet consumer. To run all approvals concurrently,
  provision at least one Step slot per department plus one for the consumer,
  using multiple Workers if the Server caps slots per Worker. Each Worker has a
  reserved read RPC slot and can scale its open slots up to `DEX_WORKER_SLOTS`
  or the Server cap.
- A non-passing approval is a business decision and is reported as failed.
  Approval call errors are retried. Both application timestamps are null when
  approval prevents application from starting. An adjustment queued for
  application also has null timestamps until the spreadsheet path takes it.
- The service specifies that HTTP 503 leaves the spreadsheet unchanged and an
  obsolete compute requires no save. An abandoned draft does not affect the
  last saved budget. The API offers no draft cleanup or lookup for reconciling
  an ambiguous write. Requests carry a stable idempotency key and the Worker
  checkpoints successful spreadsheet responses, but exactly-once effects
  after a lost response or a crash before the checkpoint depend on provider
  deduplication, which the supplied contract does not guarantee.
