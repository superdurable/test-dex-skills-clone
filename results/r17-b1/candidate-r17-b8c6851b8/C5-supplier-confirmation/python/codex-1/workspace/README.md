# Purchase order workflow

One Dex Flow owns each purchase order. A durable Timer wakes the Flow at the
48-hour deadline. Supplier replies and buyer cancellation use RPCs serialized
with the decision Steps. The first eligible supplier reply wakes the Flow and
opens arbitration for the remainder of its admission second. The earliest
second wins, and confirmation wins over decline within that second. A buyer
can cancel immediately while no eligible reply is already recorded.

Dex stores the business outcome before any fulfilment request. Declined and
cancelled orders complete without calling fulfilment. Confirmed orders run a
separate Step that sends the order to the provided service and stores the
fulfilment number. If the handoff outcome is uncertain, Dex records that
separately and keeps the order confirmed.

## Install and run

Install with Python 3.11 or newer in a virtual environment.

```sh
python3 -m venv .venv
. .venv/bin/activate
python -m pip install .
```

The controller and Worker use `DEX_SERVER_ADDRESS` (default
`127.0.0.1:8801`). The Worker reads the provided fulfilment base URL from
`DEX_TEST_SERVICES_URL` at startup. For a local Dex Server, run the following in
its own terminal using free ports. The example uses a project-local state
directory and keeps closed orders for 2,555 days.

```sh
dexcli dev --dex-port 50059 --web-port 50060 --open=false --connectors-mcp=false \
  --zd-data-dir "$PWD/.dex/server-state" --zd-config "$PWD/dex-dev.yaml" \
  --connector-config-dir "$PWD/.dex/connectors" --server-log-folder "$PWD/.dex/logs"
```

Start this application's Worker in a second terminal with the provided service
environment and your virtual environment activated.

```sh
export DEX_SERVER_ADDRESS=127.0.0.1:50059
purchase-orders worker
```

## Controller

Run these commands with the same `DEX_SERVER_ADDRESS`. Commands print JSON.
Reissuing `start` for the same purchase order number returns its existing run
while Dex retains it.

```sh
purchase-orders start PO-1001
purchase-orders confirm PO-1001 "Can ship on Friday"
purchase-orders get PO-1001

purchase-orders start PO-1002
purchase-orders decline PO-1002 "Item is out of stock"
purchase-orders get PO-1002

purchase-orders start PO-1003
purchase-orders cancel PO-1003
purchase-orders get PO-1003
```

`confirm` and `decline` are supplier operations and require a note of 1–500
characters after trimming. `start` and `cancel` are buyer operations.
Either actor uses `get`. The controller is a trusted CLI. The caller is
responsible for authenticating actors and authorizing order access if the
controller is exposed through another application.

A supplier action's `recorded` flag reports whether Dex recorded the
candidate. Read `get` for the outcome. `waiting` means there is no eligible
answer yet, and `deciding` means an eligible answer is being arbitrated.
Admission time is measured by the Worker under the order lock using
one-second intervals anchored to the Dex run's start. The 48-hour cutoff
uses that same run start and excludes arrivals at the deadline. Keep
Worker and Dex Server clocks synchronized. Buyer cancellation returns
`cancelled` as soon as its RPC commits. The Flow tracks whether cancellation
came from the buyer or the deadline.

Closed orders remain readable from Dex even when the Worker is offline.
Readability follows the Dex Server's closed-run retention. On an existing
server, set retention to cover the period during which buyers and suppliers
need to look up orders. The retention setting applies when a run starts.

The fulfilment request carries a stable order-derived idempotency key. The
supplied service contract provides no deduplication or lookup guarantee. If
the request outcome is uncertain, the Worker records
`fulfilment_status=needs_reconciliation` for an operator to investigate and
preserves the confirmed outcome. Dex makes a single handoff attempt to avoid
reposting a purchase order the service may already have received.

## Check the Flow definition

```sh
mkdir -p .dex
dexcli visualize purchase_orders/flow.py --language python --json --out .dex/purchase-order
python -c 'import json; d = json.load(open(".dex/purchase-order.json")); assert d["valid"], d["diagnostics"]'
python -m compileall -q purchase_orders
```
