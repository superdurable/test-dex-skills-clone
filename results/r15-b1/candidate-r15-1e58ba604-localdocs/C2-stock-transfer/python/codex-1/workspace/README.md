# Warehouse transfers

One Dex Flow owns one transfer. The controller accepts a transfer ID, source,
destination, product, positive quantity, and optional note. It starts the
Flow and reads its committed state by transfer ID.

Dex stores the request, status, and current phase. The warehouse service owns
stock and ledger entries. The Flow checks source stock first and refuses
without making any writes when stock is insufficient. Each of the four
ordered mutations has its own one-hour Dex retry budget. If a mutation runs
out of retries, the Flow reverses it and each preceding mutation using a
single one-day Dex retry budget. The failed mutation is included because its
outcome may be unknown. All references are stable across attempts.

Only submission and status lookup require staff input. Reversal is automatic.

## Run locally

Use Python 3.11 or later and a Dex Server compatible with `dex-python-sdk`
1.45.17. Run the commands from this directory. The worker reads the warehouse
base URL from `DEX_TEST_SERVICES_URL` at startup.

```sh
python3 -m venv .venv
.venv/bin/python -m pip install -r requirements.txt
export DEX_SERVER_ADDRESS=127.0.0.1:18801
```

Set `DEX_SERVER_ADDRESS` to your Dex Server. To run a private local Dex Server,
confirm the example ports are free or choose free ports and update the address.
Use a state directory dedicated to this instance.

```sh
dexcli dev --dex-port=18801 --web-port=18802 --zd-data-dir="$PWD/.verify/local-state" \
  --server-log-folder="$PWD/.verify/local-logs" --connectors-mcp=false --open=false &
DEX_DEV_PID=$!
printf 'Dex PID %s\n' "$DEX_DEV_PID"
```

Start the worker, then submit and inspect transfers with the controller.
`start` returns the transfer ID and Dex run ID once Dex accepts the submission.

```sh
.venv/bin/python controller.py worker &
TRANSFER_WORKER_PID=$!
printf 'Worker PID %s\n' "$TRANSFER_WORKER_PID"

.venv/bin/python controller.py start transfer-001 WH-NORTH WH-SOUTH SKU-1 12 --note "Restock"
.venv/bin/python controller.py status transfer-001
```

When finished, stop the worker and, if you started a private Dex instance,
stop that instance using the recorded PIDs.

## Behavior and assumptions

- The four business statuses are `in_progress`, `completed`, `refused`, and
  `failed`. While reversal runs, status is `in_progress` and phase is
  `reversing`. An exhausted reversal budget yields `failed` with
  `reversal: unconfirmed` and the last recovery error.
- The stock check also has a one-hour retry budget. An unavailable balance
  that exhausts those retries yields `failed` with zero warehouse writes.
- Recovery first allows in-flight requests to settle. It then attempts
  reversals from the latest stage back to the earliest. If an individual
  reversal errors, earlier ones still get an attempt. The remaining reversals
  retry within the shared day. Repeated calls use the same warehouse reference.
- Dex starts a retry budget when it first dispatches a Step. An already
  scheduled or running attempt can finish after that budget expires.
- The stock check is a snapshot. The supplied warehouse API has no reservation
  or conditional removal, so this workflow assumes conflicting stock changes
  are coordinated by the warehouse system or its callers. In-flight warehouse
  requests are assumed to settle within the documented call duration.
- Use a globally unique transfer ID for each transfer. Resubmitting the same
  ID and payload returns the same retained run. A different payload with the
  same ID is rejected. Status is readable while Dex retains the run.

## Check the source

```sh
.venv/bin/python -m compileall -q controller.py transfer_flow.py warehouse.py
mkdir -p .verify/definitions
dexcli visualize transfer_flow.py --json --python .venv/bin/python \
  --out .verify/definitions/warehouse-transfer
```
