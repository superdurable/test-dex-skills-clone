# Water meter readings

A single controller orders complete, validated gateway deliveries per meter. Dex holds one active run per meter with work. The first reading is the run's durable start input. Later readings enter its FIFO Channel through a transactional RPC. The controller assigns one admission at a time per meter and releases the in-memory entry after the last admission settles.

The Flow adds consumption, then checks for leaks in a separate Step. Only a successful leak check increments the durable completed count. That same commit either closes the run if the Channel is empty or schedules the next reading. A publish racing with completion either keeps the run open or is retried against a new run. Failed service calls keep the reading at the head of that meter's work while Dex retries.

A sequence number identifies an immutable reading within its meter. Dex records admission for each sequence in the current run and can recognize repeats from the latest completed run while Dex retains it. Consumption uses the same reference across all runs. Leak detection is treated as a repeatable check since its API has no idempotency key. It may run again after an uncertain service response or a replay from an older run.

## Run locally

Use Node.js 22 or 24 and a running Dex Server. Install from the lockfile and compile.

```sh
npm ci
npm run build
DEX_SERVER_ADDRESS=127.0.0.1:8801 PORT=8080 npm start
```

Set `DEX_TEST_SERVICES_URL` to the provided services base URL in the worker's environment. The controller listens on loopback. Set `PORT=0` to have it choose an available port. Set `DEX_BLOB_CACHE_DIR` to give each controller process its own cache directory. With `dexcli` installed, `npm run check` also validates the Flow Definition Graph.

Submit a gateway delivery and read a meter's latest progress.

```sh
curl -i http://127.0.0.1:8080/readings \
  -H 'Content-Type: application/json' \
  -d '{"meter_id":"M-1001","sequence":7,"volume_liters":1.25}'
curl http://127.0.0.1:8080/meters/M-1001
```

- `POST /readings` returns HTTP 202 and a `runId` after durable admission. If the response is lost, retry the same reading.
- `GET /meters/:meterId` returns the latest retained run's status, run ID, and `completed` count. The count is per run and includes only readings that passed through both services. A meter with no retained run reports `idle` and zero.
- Route a meter's deliveries through one controller instance to preserve their arrival order. Independent meters may use different instances. The gateway should resend unconfirmed deliveries after a controller restart.
