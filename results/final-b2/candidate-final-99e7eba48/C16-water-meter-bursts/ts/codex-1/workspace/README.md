# Smart meter readings

One `MeterReadingsFlow` runs per active meter, keyed by a SHA-256 hash of the meter ID. The first reading is the start input; subsequent readings are published by the `submitReading` RPC to a FIFO Channel. One Step consumes one reading at a time, calls consumption then leak checking, commits the completed counter, and atomically closes only if the Channel is empty. A publication that loses the close race is retried against a new run. Different meters use independent Flows. Closed runs are retained by Dex but do not execute; the completed count is for the current or most recently completed run, not a lifetime total.

The controller serializes admission calls per meter in the order they enter this process, and releases its per-meter memory after admission. Assumptions: one controller process receives each meter's traffic; the gateway sends that meter's requests in arrival order and, after an admission error or an ambiguous network result, retries the same reading before sending subsequent readings. Multiple controller replicas need a durable, ordered ingress partitioned by meter before this boundary. `sequence` is a nonempty string (to avoid integer precision loss), is stable for a meter reading, and the same meter/sequence always carries the same volume. Volumes are finite and nonnegative.

A successful POST means Dex accepted the reading, not that both service calls are done. Uncertain transport failures return an error; the gateway must retry. A duplicate can be delivered again, including after a successful RPC whose response was lost. Consumption must ignore repeats using `(meterId, sequence)` as specified. Leak checking must be safe to repeat using the same identity: a Step may repeat after either call succeeds but before Dex commits. Both service functions here are deliberately fixed-result stubs; they neither maintain a household record nor perform a real leak analysis. In production, replace them with bounded, retry-safe service integrations, including reconciliation of unknown outcomes. The counter counts handled deliveries, including duplicates, rather than distinct sequence numbers. Permanent service failures need operational recovery before claiming production readiness.

## Run locally

Requires Node 22 or 24, npm, and a compatible `dexcli` with server-zd. Install and render:

```sh
npm ci
npm run check
dexcli dev --open=false --connectors-mcp=false --flow-rendering-dir definitions --zd-data-dir .dex-data
```

In another terminal, run `npm start`. Set `DEX_ADDRESS` if Dex selected another port, and optionally `PORT` or `BLOB_DIR`. The controller binds loopback only. To send and inspect a reading:

```sh
curl -X POST http://127.0.0.1:3000/readings -H 'content-type: application/json' -d '{"meterId":"m-1","sequence":"1","volume":12.5}'
curl 'http://127.0.0.1:3000/state?meterId=m-1'
```

GET returns the current/latest run's committed `completed` count. A missing meter returns an error. Dex Web provides run history and diagnostics. The HTTP endpoints are a minimal trusted gateway/operator boundary and do not implement authentication. No user actions besides reading submission are required for this process.
