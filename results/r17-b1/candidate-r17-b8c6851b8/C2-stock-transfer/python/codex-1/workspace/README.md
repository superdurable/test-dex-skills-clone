# Warehouse transfer

Each transfer is a Dex Flow. The controller submits it and reads a durable
status snapshot. Staff submit a transfer to start the stock check and the
four warehouse stages. Dex advances the stages automatically.

The stock check runs before any warehouse write. Insufficient stock ends
the transfer as `refused`. Otherwise Dex writes the dispatch note, removes
source stock, writes the arrival note, and adds destination stock. Each
forward stage has its own one-hour Dex retry budget. The read-only stock
check also has one hour to recover from outages.

A stage that exhausts its retries starts rollback at that stage and works
back toward dispatch. A failed response can follow a successful write, so
the failed stage is included. Each forward operation and its reversal have
separate deterministic references. Rollback has one shared 24-hour retry
budget. The status is `in_progress` while rollback is active and `failed`
when rollback finishes or exhausts its budget. The snapshot distinguishes
`restored` from `unconfirmed` rollback.

The warehouse API provides a stock snapshot. The transfer assumes that
competing withdrawals cannot invalidate that snapshot before removal.
A cross-client guarantee requires a reservation or conditional removal
from the warehouse API. Rollback relies on the service's documented
bounded calls and reference semantics. Dex retry budgets govern scheduling.
An in-flight or already queued attempt can finish after its budget.

## Install and run

Use Python 3.11 or newer and an accessible Dex gRPC endpoint. Install the
project from this directory.

```sh
python -m venv .venv
. .venv/bin/activate
python -m pip install .
```

Set `DEX_TEST_SERVICES_URL` to the supplied warehouse service URL and set
`DEX_SERVER_ADDRESS` to the Dex gRPC address if it differs from
`127.0.0.1:8801`. Start the worker in a terminal and leave it running.
The worker prints its PID when it registers with Dex.

```sh
warehouse-transfer worker
```

In a second terminal with the same Dex address, submit a transfer and read it.

```sh
warehouse-transfer start --transfer-id transfer-042 \
  --source WH-NORTH --destination WH-SOUTH --product SKU-1 \
  --quantity 12 --note "Replenishment"
warehouse-transfer status transfer-042
```

The start command prints the transfer ID, Dex Flow ID, and run ID as JSON.
Supply your own transfer ID when the client may need to retry submission
after an uncertain response. Repeating the same ID and request returns the
original run. A different request for that ID is rejected. IDs identify
one logical transfer and should remain unique across deployments that
share the same warehouse service.

The status command prints `in_progress`, `completed`, `refused`, or `failed`
alongside the stage, rollback outcome, and reason where applicable. It
reads committed Dex state and works while the worker is offline and for
closed runs retained by Dex. The equivalent Python calls are
`TransferController.start_transfer` and `TransferController.get_state`.

To check the Flow graph with `dexcli`, run this from the project root.

```sh
dexcli visualize warehouse_transfer/flow.py --json --out - --python .venv/bin/python \
  | .venv/bin/python -c 'import json, sys; raise SystemExit(not json.load(sys.stdin)["valid"])'
```
