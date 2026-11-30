# Regional budget revision

A TypeScript Dex application. One `RevisionRound` run owns a bounded list of up to 100 distinct departments. It starts all approval checks in parallel. Each successful check queues for one durable Channel token; the holder opens a draft, computes, and saves before returning it. Every application-controlled failure or withdrawal also returns the token. A Join records one result per department and the completed report is retained in a Dex Attribute. No user actions are needed after start; the controller starts the run and reads the final state.

Assumptions: approval always succeeds in the fake service; department names identify adjustments; amounts and balance are numeric units (use integer minor currency units in production); the initial balance is supplied per round. The open/save failure flags fail both attempts. The obsolete flag withdraws during computation. The fake services are pure functions, and the Dex balance Attribute simulates the spreadsheet's committed balance. A report's start is when the token is handed to the draft sequence and finish is the time of the terminal stage or recovery. Timestamps use the worker's wall clock for reporting only, not decisions. Approval failures have null application times because application never began. A run with no departments ends with an empty report.

Each stage has its own Dex retry policy of two attempts, with failure recovery; a save retry keeps the already computed figure. Check timeout is four hours, computation ten minutes, and open/save one minute per attempt. Real services would require idempotency keys, bounded calls and reconciliation of uncertain writes before these fakes are replaced; no real integration or credentials are included. Do not cancel protected steps independently: doing so can strand or duplicate the token.

## Run

Use Node 22 or 24, npm, and a compatible `dexcli` (verified with v1.48.0). Install with `npm ci`, then run `npm run check` to compile and render the FDG. In another terminal run:

```sh
dexcli dev --open=false --connectors-mcp=false --flow-rendering-dir definitions --zd-data-dir .dex-data
```

Set `DEX_SERVER_ADDRESS` to the printed Dex Server address and run `npm start -- [input.json] [flow-id]`. Omit input to run the supplied scenario. Example input:

```json
{"initialBalance":1000,"adjustments":[{"department":"Sales","amount":20},{"department":"IT","amount":-5,"failOpen":true},{"department":"HR","amount":3,"obsolete":true},{"department":"Finance","amount":10,"failSave":true}]}
```

The controller prints the Flow and run IDs, waits up to 24 hours for completion, and reads the retained report and balance using the Dex Client. A wait timeout does not stop the Flow. Read an existing run with `npm start -- read FLOW_ID`; the report is null until all departments finish. A Worker must remain running for an open run to progress. Use Dex Web to inspect the run and its history. Starts use a unique default ID and disallow ID reuse. Retain the state directory for subsequent reads; Dex Web is a local management interface, not an authenticated production boundary.
