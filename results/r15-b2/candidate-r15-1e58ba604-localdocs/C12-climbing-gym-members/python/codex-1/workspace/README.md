# Climbing gym directory and check-ins

Each gym has one Dex Flow. Joining opens an empty directory and log. The Flow waits for the leave request and completes when it is received. All member and log operations target that gym's run. Leaving closes both collections to staff operations. Dex retains closed run data according to its server retention settings.

The directory stores one AttributeMap instance per canonical card. Registration and patch updates load and lock only that instance. Lookups load the same instance without taking its lock. Staff can retry a same-card lock conflict. The log has an independent append lock, an open chunk of up to 99 entries, and sealed chunks of 100. Dex commits a check-in, its sequence, and any chunk rollover together.

A page cursor identifies the gym run and the last sequence in the requested window. A page returns up to 100 entries in descending sequence order, its own cursor, and the cursor for older entries if any. Reusing a cursor returns the original entries after further appends and chunk rollovers. Omit the cursor to open a fresh view of the newest entries.

## Assumptions

- A gym ID identifies one enrollment while Dex retains it. Use a fresh ID for a later enrollment. An in-flight action racing with leave may commit before the Flow completes.
- Card numbers are case insensitive and whitespace anywhere is ignored. The normalized card is immutable and may contain up to 64 UTF-8 bytes. A waiver date is required in `YYYY-MM-DD` form. Staff supply a name, a tier, and a Boolean belay flag when registering.
- A check-in records any valid card number, including one without a directory record. The Worker assigns a UTC time when it appends the check-in. Dex sequence breaks timestamp ties and preserves order if the clock moves backward.
- One Dex run holds the complete history. The included server configuration provisions a 4 GiB active-state budget per gym, for 300,000 members plus multi-million-entry logs. Budget and disk use depend on encoded record sizes and history retention. Dex records the budget when a run starts.

## Run locally

Install Python 3.11 or later, the dependencies in `requirements.txt`, and a version of `dexcli` with server-zd. Run these commands from this directory.

```sh
python3 -m venv .venv
.venv/bin/python -m pip install -r requirements.txt

# Choose unused ports and a state directory for this gym application.
dexcli dev --dex-port 18801 --web-port 18802 \
  --zd-config dex-server.yaml --zd-data-dir .local/gym-state \
  --server-log-folder .local/gym-server-logs \
  --connectors-mcp=false --open=false
```

In another terminal, use the gRPC address printed by Dex. The demo uses a new gym ID, runs each operation, and prints the results.

```sh
.venv/bin/python controller.py --address 127.0.0.1:18801
GYM_DEX_ADDRESS=127.0.0.1:18801 .venv/bin/python verify.py
```

For Python callers, `serve_controller` starts the Worker and returns an asynchronous `GymController`. Pass the value returned by `join` to the member and log methods and to `leave`. Use `status` with the gym ID to read the enrollment status. Registration reports duplicate cards and updates report missing cards. When Dex reports `RpcLockConflictError` on a same-card write, retry the original patch so it merges into the latest committed record. The controller retries check-in lock conflicts with backoff.

Pass a stable `request_id` when retrying a write whose outcome is uncertain. Use the same input and a distinct ID for each logical action. Dex's deduplication window is finite.

The integration check covers 205 check-ins, page rollover, competing desks, gym isolation, a replacement Worker, and closure. The 300,000-member and multi-million-check-in counts were sized by storage layout and were not load-tested.
