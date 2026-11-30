# City archive digitization

One Dex Flow owns each collection's progress. It queues the first OCR and color correction boxes in parallel. Each service has its own durable queue for the city archive customer. A service reserves a box through its collection's admission RPC, calls the provider with a stable reference, then reports the result. A durable one-minute cooldown starts before that service can reserve another box. Each success commits the count and schedules the next box for that kind.

The collection's stop RPC and admission RPC use the same short-lived lock. The reservation commit defines when a box is in progress. A stop ends queued work immediately and lets reservations drain, including one committed just before the stop whose HTTP request has yet to reach the service. The collection Flow completes when both kinds reach a terminal state. The controller reads committed progress directly from Dex, including for retained closed runs.

Provider references are derived from collection ID, service, and box number. Recovery repeats the same reference if the server or Worker loses an in-flight result. Committed successes advance the collection checkpoint. Ambiguous provider failures retry the same box. Definitive provider rejections are recorded as failures.

## Run locally

Use Python 3.11 or later and a running Dex server. Install the released SDK and HTTP client in a virtual environment.

```sh
python3 -m venv .venv
.venv/bin/python -m pip install -r requirements.txt
```

For a new local Dex server, choose unused gRPC and Web ports and give the server a state directory under this project. Keep that directory when restarting the server. Set `DEX_SERVER_ADDRESS` to the gRPC address and make sure `DEX_TEST_SERVICES_URL` is exported to the Worker.

```sh
dexcli dev --open=false --connectors-mcp=false --dex-port 8801 --web-port 8802 --zd-data-dir .dex/state
```

After Dex reports that it is ready, run the Worker in its own terminal.

```sh
.venv/bin/python controller.py worker
```

In another terminal with the same Dex address, use the collection ID for all controller commands.

```sh
.venv/bin/python controller.py start C-17 2000
.venv/bin/python controller.py status C-17
.venv/bin/python controller.py stop C-17
```

`start` returns the Dex Flow and Run IDs. Repeating the same collection ID and box count returns the same run while it is retained. `stop` is repeatable and returns the committed state at the time of the read. `status` reports `boxes_done`, `phase`, and `stopped_early` for each service. The flag is true when the archivist's stop ended that kind before its full count. A provider rejection appears as `failed` with its error and the count of fully processed boxes. `ended` indicates that both kinds have reached terminal states. Service queues remain available for the next collection.

Collection IDs identify immutable digitizations. Use a new ID for a distinct digitization. All collections in one Dex deployment share the city archive's provider account and therefore the service cooldowns.

## Check the source

```sh
.venv/bin/python -m compileall -q controller.py digitization.py service_lane.py domain.py &&
mkdir -p .dex/definitions &&
dexcli visualize digitization.py --json --out .dex/definitions/collection &&
dexcli visualize service_lane.py --json --out .dex/definitions/queue
```
