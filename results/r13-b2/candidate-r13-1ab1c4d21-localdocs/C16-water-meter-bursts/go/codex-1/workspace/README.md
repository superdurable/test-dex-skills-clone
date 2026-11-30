# Water meter readings

A Dex run processes one burst for one meter. The first reading is the start input. While a run is active, a transactional RPC appends readings to its durable FIFO channel. One chain of steps takes a reading, records consumption, checks for a leak, and commits the completed count. The last step asks Dex to close the run only if the channel is empty at commit. If an enqueue loses the close race, the controller tries to start a fresh run with that reading.

Consumption and leak detection have separate recovery checkpoints. A provider failure keeps the current reading at the head of the work until the call succeeds. Consumption writes use the same meter-and-sequence reference on every attempt. Leak detection is treated as a repeatable check. Its contract has no idempotency guarantee for HTTP call counts, so a lost response or a worker failure before the completion commit can repeat a check.

The sequence is an identity, and the gateway determines the order. Within a controller, concurrent submissions for a meter enter the FIFO in the order their valid requests reach admission. Use one ordered gateway stream per meter, and retry an unconfirmed reading before sending later readings for that meter. A repeated meter-and-sequence pair is assumed to carry the same volume. Dex suppresses replays recorded on the latest run, and the worker suppresses duplicate sequences within a run. A replay after a newer run has superseded the matching run, or after Dex retention expires, may run the leak check again. Consumption still deduplicates by its stable reference.

## Run

Use Go 1.26 and a compatible Dex server. The app runs a shared Dex worker and a JSON HTTP controller. Set `DEX_ADDRESS` to the Dex gRPC address and `DEX_TEST_SERVICES_URL` to the provided services URL. The controller defaults to `127.0.0.1:8080` and can be configured with `LISTEN_ADDRESS`. The local Dex blob cache defaults to `.watermeter-cache` and can be configured with `DEX_CACHE_DIR`.

```sh
go build -o watermeter ./cmd/watermeter
./watermeter
```

Submit a reading. A `202` confirms durable admission. Retry a `503` or a lost response with the same reading.

```sh
curl -i http://127.0.0.1:8080/readings \
  -H 'Content-Type: application/json' \
  -d '{"meter_id":"M-1001","sequence":7,"volume_liters":12.5}'
```

Read the latest run's status and completed count. The count starts at zero on each new run and advances after both calls succeed. A completed run remains readable for Dex's configured retention window. A meter with no retained run returns `404`.

```sh
curl --get http://127.0.0.1:8080/progress --data-urlencode 'meter_id=M-1001'
```

Validate the Flow graph with `dexcli visualize meter/flow.go --json --out -`.
