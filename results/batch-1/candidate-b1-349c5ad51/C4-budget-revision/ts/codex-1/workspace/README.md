# Regional budget revision round

One `BudgetRound` Flow owns a single revision round. Its input supplies the starting balance and up to 100 uniquely named department adjustments. The initial Step starts all checks in parallel and creates one token. Checked branches take that token before opening a draft; the token remains held through computation and save, and is returned for saved, withdrawn and failed adjustments. Each stage has its own two-attempt retry policy and failure route. The join records one result per branch and retains the report and final balance as Dex Attributes. A zero-adjustment round produces an empty report.

The example's approval check always passes. The spreadsheet functions are deterministic local stand-ins: compute adds the adjustment to the last saved balance, and `failOpen`, `obsolete`, and `failSave` exercise the requested branches. They are not real integrations. A production service must supply durable idempotency keys and reconcile uncertain effects before retrying; a real slow call must respect the configured timeout and heartbeat requirements. Checks have a four-hour attempt timeout; compute has a 30-minute attempt and heartbeat timeout. Adjust those operational limits for the real services. The fake flags cause every attempt of that operation to fail.

The report's timestamps are Dex scheduling timestamps: `startedAt` is when the branch's Begin Step became pending after acquiring the token, and `finishedAt` is when its Finish Step became pending after the final stage or failure route. They are durable across retries and may precede actual execution due to worker queueing. A check failure never enters application and is reported with equal timestamps at the failure recovery step. The final report is retained in Dex and can be read after the Flow closes. There are no human actions inside the round: the controller exposes the requested start and state read, and no UI is built.

## Run locally

Use Node 22 or 24 and a compatible Dex CLI/server. This project pins `@superdurable/dex` 1.45.16. Install dependencies with `npm ci`, then:

```sh
npm run build
npm run visualize
dexcli dev --flow-rendering-dir definitions --zd-data-dir .dex-data --connectors-mcp=false --open=false
```

In another terminal, use the server address printed by `dexcli dev` (the default is `127.0.0.1:8801`):

```sh
DEX_ADDRESS=127.0.0.1:8801 npm start -- run quarterly-2026-q4 example.json
DEX_ADDRESS=127.0.0.1:8801 npm start -- read quarterly-2026-q4
```

The `run` command starts a worker, submits the round, waits for completion, and prints its retained state. Keep it running while the round is active. `read` inspects a running or retained round. A Flow ID is a round identity and cannot be reused for a different request; retries with the same input attach to the original. There are no external credentials or connectors in this example. Dex Web is a local operational tool; authorization for finance staff belongs at a trusted deployment boundary.
