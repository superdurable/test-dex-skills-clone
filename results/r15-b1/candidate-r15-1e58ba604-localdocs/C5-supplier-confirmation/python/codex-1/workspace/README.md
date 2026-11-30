# Supplier purchase order decisions

Each purchase order has one Dex Flow, identified by its purchase order number. Buyers place and cancel orders. Suppliers confirm or decline with a note of 1 to 500 characters. Both can read the same order state. The controller is for trusted callers and assumes their application authenticates users and authorizes each operation.

The Flow starts in `waiting`. A transactional RPC under the order's decision lock records the first eligible action and wakes the waiting Step. A durable Dex Timer uses the same decision lock to cancel an unanswered order. The cutoff is 48 hours from the Dex run start time at the SDK's one-second precision. At the cutoff, expiry wins over an incoming action. A buyer cancellation takes effect in the RPC commit, with no waiting period.

Separate submissions are ordered by their Dex decision commit. A simultaneous pair is two supplier answers submitted as one atomic action. The confirmation and its note win that tie. Once the decision is stored, subsequent actions return the existing decision. Reads use Dex Attributes and work for retained closed runs without a Worker. The supplied server config retains closed orders for 36,500 days. Apply it before placing orders so closed outcomes and purchase order identities remain readable for that period.

Declined and cancelled orders close in Dex. A confirmed order moves to a separate Step that POSTs to the fulfilment service and stores the returned fulfilment number. This Step retries transient failures. If fulfilment fails, the Dex run can fail while the business outcome remains confirmed. The Step sends a stable `Idempotency-Key` derived from the purchase order number. The service contract does not document deduplication, so exactly-once handoff depends on the receiver honoring this key.

## Run

Use Python 3.11 or newer and a compatible Dex Server. From this directory:

```sh
python3 -m venv .venv
.venv/bin/python -m pip install -r requirements.txt
```

Point `DEX_SERVER_ADDRESS` at your Dex Server (default `127.0.0.1:8801`) and export the provided `DEX_TEST_SERVICES_URL`. Keep the Worker running while orders are open. On an existing Dex Server, apply the retention setting in `dex-server.yaml` before starting orders.

For a local Dex stack, choose unused ports and a dedicated data directory. For example, if ports 18801 and 18802 are free:

```sh
dexcli dev -open=false -connectors-mcp=false -dex-port 18801 -web-port 18802 \
  -zd-data-dir .dex-cache/server -server-log-folder .dex-cache/logs -zd-config dex-server.yaml
```

Use `DEX_SERVER_ADDRESS=127.0.0.1:18801` in the Worker and controller shells for that example.

```sh
.venv/bin/python controller.py worker
```

From a separate shell with the same Dex Server address:

```sh
.venv/bin/python controller.py start PO-1001
.venv/bin/python controller.py confirm PO-1001 "Ships on Friday"
.venv/bin/python controller.py read PO-1001
.venv/bin/python controller.py wait PO-1001

.venv/bin/python controller.py start PO-1002
.venv/bin/python controller.py decline PO-1002 "Out of stock"

.venv/bin/python controller.py start PO-1003
.venv/bin/python controller.py cancel PO-1003

.venv/bin/python controller.py start PO-1004
.venv/bin/python controller.py simultaneous PO-1004 "Can ship" "Out of stock"
```

Commands return JSON. Action responses include `applied` and the committed decision. Use `--request-id` on an action to retry the same logical request with the same ID and payload. `read` returns the current state, including the fulfilment number once stored. `wait` waits for run completion, up to `--seconds` (default 30). Repeating `start` with the same order number attaches to that order's existing run.

## Source checks

```sh
.venv/bin/python -m py_compile purchase_order.py controller.py
dexcli visualize purchase_order.py --python .venv/bin/python --json --out -
```

The graph is valid. The analyzer warns that the decision Attribute has no declared lock requirement. The pinned Python SDK supports locking in handler options, which both decision writers use, and does not expose the separate Attribute declaration.
