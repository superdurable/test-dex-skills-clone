# Meter readings

A Go controller and Dex worker for short-lived, per-meter processing. Requires Go 1.26.5, Dex SDK v1.45.16, and a compatible Dex Server. The local development stack was exercised with dexcli v1.48.0.

```sh
mkdir -p definitions
dexcli visualize meter.go --schema-version 2.0 --json --out definitions/meter
dexcli dev --open=false --connectors-mcp=false --flow-rendering-dir definitions --zd-data-dir .dex-data
# In another terminal:
go run .
```

The controller takes one JSON command per line on stdin and writes one JSON response per line. For example:

```json
{"action":"submit","reading":{"meterId":"meter-1","sequence":100,"volume":2.5}}
{"action":"submit","reading":{"meterId":"meter-1","sequence":101,"volume":3}}
{"action":"state","meterId":"meter-1"}
```

Set `DEX_ADDRESS` to change the default `127.0.0.1:8801`. `submit` acknowledges only after Dex accepts the start or submission RPC. On an error, the gateway must retry the same reading and must not send a later reading for that meter until it receives an acknowledgement. This sequential stdin controller provides that ordering for one gateway stream; multiple gateway instances need an upstream per-meter ordered partition or equivalent serialization. Different meters can be served concurrently by separate ordered ingress partitions. Neither sequence numbers nor concurrent RPC arrival times establish arrival order on their own.

`state` reads the completed count for the current run, or the most recent run when closed. It is committed after both calls finish; it starts at zero for each new run, and a burst can span multiple runs if a run drains between arrivals. It is not a lifetime meter counter. The Flow's `GetDexSummary` and `GetDexDisplay` also expose this count. Dex retains completed run data according to server retention; no run remains active once its queue is empty.

## Design and limits

The Flow ID is the SHA-256 of the meter ID. A reading starts a run, or a transactional `SubmitReading` RPC enqueues it on the existing run's durable FIFO channel. The single Step processes one reading at a time, first recording consumption and then checking for a leak. It increments the durable count and uses `ForceCompleteIfChannelsEmpty` to atomically close or schedule the next reading. If submission finds a closing or closed run, the controller retries starting/submitting until accepted or its deadline expires. Start and RPC request IDs derive from the sequence number; a sequence number must uniquely identify a reading for its meter, including retries, and retries must carry the same volume.

`addConsumption` and `checkLeak` are fixed-result stand-ins, as requested. Replacing them requires bounded calls honoring cancellation. Consumption must use `(meter ID, sequence)` as its idempotency reference. Dex can retry the Step after either call or after a lost commit, and request deduplication is scoped to a run and bounded by server retention. Therefore the leak check must also tolerate repeated checks or deduplicate by that same reading identity; otherwise exactly-once leak side effects cannot be guaranteed from the given service contract. A duplicate delivered after the original run is no longer the latest can be processed again. No cross-run deduplication store is provided. Never treat a timeout as proof that a submission or service call did not happen.

The fixed stubs cannot fail. With real services, configure retry/failure handling and recovery for outages and ambiguous outcomes before production; a terminally failed run requires operator recovery and must not be replaced while it still has unprocessed work. The implementation uses no real provider, Connector, UI, or credentials.

Verification: `go test ./...`, `go build ./...`, and the FDG command above. A local smoke test submitted two readings and observed `completed: 2`; a 50-reading burst was also accepted. These checks do not prove distributed gateway ordering or provider behavior.
