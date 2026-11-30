# Regional budget revision

A TypeScript Dex Flow for one revision round. The input contains an initial saved balance and one adjustment per uniquely named department. Every approval check starts as a parallel branch. An approved branch consumes the single durable spreadsheet permit, records its application start, then opens, computes, and saves in separate Steps. Each Step has two attempts; exhausted retries go to a recovery Step that records failure and returns the permit. Obsolete computations return the permit and report withdrawal. A Dex Join waits for all branches and stores the report and final balance as Flow Attributes. Order is deliberately unspecified.

The approval and spreadsheet functions in `src/budget.ts` are fixed-result stand-ins. `failOpen` and `failSave` fail both attempts; `obsolete` withdraws at computation. The fake approval always passes. No real services are contacted. Failed approval checks, if the fake is changed to throw, are reported with null application timestamps because application never began. Other timestamps are UTC and cover permit acquisition through the terminal outcome. The terminal report is printed as JSON and remains available as the `report` Attribute until the Flow is purged. There are no user actions after starting the round: checks are service calls, not human approvals.

## Run

Use Node 22 or 24, the supported SDK versions, and a compatible Dex Server. For a local server, run `dexcli dev --open=false` in another terminal. Then:

```sh
npm ci
npm run build
npm start -- example-round.json
```

Set `DEX_SERVER_ADDRESS` if the server is not at `127.0.0.1:8801`; set `DEX_BLOB_DIR` to change the local cache directory. Optionally supply a stable Flow ID as the second argument, for example `npm start -- example-round.json budget-q1`. Reusing that ID attaches to the same start request; use the same input on retries and a new ID for a new round. The controller waits up to 24 hours and reads the committed balance and report. If its wait expires or it is interrupted, rerun with the same ID and input; the server retains the process state. Keep a compatible Worker running for work to proceed.

The default example yields balance 1050, two saved adjustments, two failures, and one withdrawal; the ordering may differ. An empty list completes with an empty report. The JSON input uses numeric amounts, so this example is intended for fixed test values; a real money integration should use a precise unit such as integer cents.

## Boundaries

The permit is a durable Channel message consumed before opening and returned atomically with each terminal branch outcome. The saved balance changes atomically with successful completion of the save Step. Retries of save reuse the computed value and do not call compute again. This demo's fake functions have no external side effects. Real spreadsheet services would need idempotency keys and reconciliation for a save whose remote result is uncertain, and timeout/cancellation support; simply replacing these stubs with real calls would not provide those guarantees. The single permit coordinates adjustments within one round only, so independent rounds must not concurrently change the same real sheet without additional cross-round coordination.
