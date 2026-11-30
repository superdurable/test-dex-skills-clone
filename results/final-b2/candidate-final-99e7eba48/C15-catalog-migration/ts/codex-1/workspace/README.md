# Library catalog migration

A TypeScript Dex application with a command-line controller; no UI or real service calls. A migration number identifies one branch and one Flow. The only business action is starting a migration. The controller also reads committed counts and can wait for completion. Dex Web can inspect runs; it is not required by the controller.

## Run locally

Use Node 24, npm, and a compatible `dexcli` (verified with dexcli 1.48.0 and Dex SDK 1.45.16). In separate terminals:

```sh
npm ci
npm run check
dexcli dev --open=false --connectors-mcp=false --flow-rendering-dir definitions --zd-data-dir .dex-data
npm start -- worker
```

Then in another terminal:

```sh
npm start -- start 123 Central
npm start -- status 123
npm start -- wait 123
```

`DEX_ADDRESS` overrides `127.0.0.1:8801`; `DEX_CACHE_DIR` overrides the per-process disposable BlobCache directory. Keep the Worker running for the migration. The wait command has a two-minute client timeout, which does not stop the migration; use status or wait again. Dex Web is printed by `dexcli dev`.

## Model and assumptions

- The initial Step records the migration, starts one sequential page reader and one ordered writer in parallel, and initializes durable counts. There are no human decisions or other user actions.
- Page fetches are sequential because only a page's result supplies the next page. A successful fetch atomically commits its count and a bounded page message to a durable FIFO Channel. The reader immediately proceeds; it does not wait for writes. The final message marks end of export. Up to 4,000 full 500-record pages can be queued, plus the end marker; infrastructure must be sized for their actual serialized content and history. No maximum record size is specified.
- The writer consumes one page at a time, stores only that active page in an AttributeMap, and performs one record per Step. It commits the count only after the write is acknowledged and only then schedules the next record. Once the end marker is consumed, all preceding records have been acknowledged and the Flow completes with the two counts. Counts are committed state; an in-flight external call is not yet counted. A failed or timed-out Flow is visible in `engineStatus`; it must not be interpreted as completed even if the last durable business status says running.
- Page reads must be deterministic on retry and maintain a stable snapshot and export order for the migration. Page tokens are represented as increasing integers, beginning at zero. A page has at most 500 records, the export at most 2 million, and record numbers are unique within the destination's deduplication scope. The destination must durably deduplicate repeated calls by record number and acknowledge a write only when its ordering guarantee is established. If the destination deduplicates across branches or migrations, its reference namespace must be adapted before integration.
- The fixed stand-ins return three records in two pages and acknowledge writes without side effects. Replace the two functions in `src/services.ts` with the real service adapters; preserve timeout/cancellation, stable paging, idempotency, and ordering semantics. Retrying an uncertain write is safe only under the stated destination contract. Each call has bounded timeouts and retries; exhausted failures fail the Flow and require operator diagnosis. No shutdown date was supplied, so the Flow does not invent a cutoff or stop reading early.
- Starts use a stable Flow ID derived from the migration number, a request ID derived from the complete start request, and disallow ID reuse. A repeated identical start attaches to the same run; a different branch for the same number conflicts. The caller is trusted; authentication and authorization are outside this minimal local controller.
- Dex owns durable process state, the queued pages, and counts. Each page is deleted from active state after it is written. No Connector is used because the user explicitly requested fixed local service functions. No SubFlows, external database, or custom UI are needed.

The reader uses a 65-second call timeout and 70-second Step/heartbeat budget; the writer uses 25 and 30 seconds. Each permits five attempts over a bounded retry window. Retention, server capacity, real-service rate limits, outage recovery, production authorization, and compatibility across future code changes need operational decisions before deployment. The fixed sample demonstrates the integration, not two-million-record throughput or a real catalog's ordering and idempotency guarantees.
