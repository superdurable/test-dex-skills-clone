# Water meter readings

A gateway submits readings to the controller. Each meter has a stable Dex Flow ID and at most one active run. The first reading starts a run. The remaining readings enter a durable FIFO Channel through an admission RPC. One Step records consumption, then a separate Step checks for leaks and updates the run's completed count. Dex checks the queue and closes the run in the same commit as the last completion. A submission that loses this race retries against the next run.

The controller serializes submissions for the same meter in the order it receives complete, valid requests. Admissions for distinct meters proceed independently. Deploy one admission controller per meter, and have the gateway retry any unconfirmed reading before sending later ones for that meter. Meter ID and sequence number identify an immutable reading. Sequence numbers serve as identifiers and the process uses arrival order.

## Run locally

Use Node.js 24 and a compatible Dex Server. Install and build with `npm ci` and `npm run build`. With `dexcli` on your path, `npm run check` also validates the Flow definition graph. For an isolated local Dex instance, choose two free ports and run this in a separate terminal.

```sh
dexcli dev --dex-port 28771 --web-port 28772 \
  --zd-data-dir "$PWD/.local/dex-state" \
  --server-log-folder "$PWD/.local/dex-logs" \
  --connectors-mcp=false --open=false
```

With `DEX_TEST_SERVICES_URL` exported in the controller's environment, start the worker and controller together.

```sh
DEX_SERVER_ADDRESS=127.0.0.1:28771 PORT=28773 npm start
```

`DEX_SERVER_ADDRESS` defaults to `127.0.0.1:8801`. The HTTP controller defaults to `127.0.0.1:8080`. `HOST`, `PORT`, and `DEX_BLOB_CACHE_DIR` override the controller interface, port, and local SDK cache directory.

## Controller API

Submit a reading. A `202` confirms durable admission. The controller chooses whether to start a new run or enqueue in a current run.

```sh
curl -i http://127.0.0.1:28773/readings \
  -H 'Content-Type: application/json' \
  -d '{"meter_id":"M-1001","sequence":7,"volume_liters":12.5}'
```

Read committed progress for the current or latest retained run.

```sh
curl -G http://127.0.0.1:28773/meters/progress --data-urlencode 'meter_id=M-1001'
```

The response includes `run_id`, `status`, `completed`, and `last_completed_sequence`. The count starts at zero in each run and advances only after both services succeed for a reading. A meter with no retained run returns `404`. A completed run retains its final count in Dex history without a live Step or timer.

## Retries and replay

- Transient admission errors are retried at the head of that meter's queue. After a network error or controller shutdown, resend the same reading when its admission is unconfirmed.
- The current or latest retained run stores admission receipts by sequence. A gateway replay matching that run's receipt is acknowledged without enqueueing again. A replay from a superseded or purged run can be processed again. The consumption service deduplicates it using the same reference.
- Dex retries the consumption call and the leak check as separate Steps. If a retry budget expires, a durable timer schedules another attempt at the same stage, so later readings stay queued behind it. A leak check can repeat if the service accepted it and the result was lost before Dex committed. The leak endpoint is treated as a repeatable check since its API supplies no idempotency key.
