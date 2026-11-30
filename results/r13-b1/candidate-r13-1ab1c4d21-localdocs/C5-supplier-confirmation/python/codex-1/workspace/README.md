# Purchase order decisions

One Dex Flow owns each purchase order. Its start input is the purchase order number, which is also the business identifier. The 48-hour response window starts when Dex creates the run. Starting the Flow represents placing an order that the supplier can already access.

- The supplier submits a confirmation or decline with a note. The buyer can cancel while no timely supplier response is recorded. Both actors use the same status read.
- The action RPCs and decision Steps share a lock. A confirmation or buyer cancellation commits the outcome immediately. A decline reserves the earliest admission time while a short durable Timer allows a confirmation from that same clock interval to take precedence. Admission times are sampled by the Worker under the lock in 100 ms UTC intervals. Each action at or after the deadline is refused. The deadline Timer and action wake-up Channel both lead to the recorded decision.
- The fulfilment Step sends only confirmed orders to the service. It records a fulfilment number or hands an exhausted failure to the archive Step. Confirmed remains the business outcome even if fulfilment fails.
- The archive Step writes the terminal record to an add-only SQLite archive before the Dex run closes. Dex serves current state and retained runs. The archive serves historical lookups after Dex purges a run. Configure a persistent shared archive path for the Worker and controller.

## Run locally

Use Python 3.11 or later, `dexcli`, and the fulfilment service described in
[SERVICES.md](SERVICES.md).

```sh
python3 -m venv .venv
source .venv/bin/activate
python -m pip install -r requirements.txt
make check PYTHON=python
```

Use an existing Dex server or start a local one on free ports with its own state
directory. For example, if ports 18801 and 18802 are free, run this in a separate
terminal.

```sh
dexcli dev --dex-port 18801 --web-port 18802 --zd-data-dir .local/dex-state \
  --flow-rendering-dir .local/definitions --connectors-mcp=false --open=false
```

Set `DEX_ADDRESS` to the server's gRPC address in the Worker and controller
terminals. Set `DEX_TEST_SERVICES_URL` to the provided service base URL in the
Worker terminal, then start the Worker.

```sh
export DEX_ADDRESS=127.0.0.1:18801
python controller.py worker
```

After the Worker reports readiness, use the controller from another terminal
on the same machine. The commands print JSON.

```sh
export DEX_ADDRESS=127.0.0.1:18801
python controller.py start PO-1001
python controller.py confirm PO-1001 'All items will ship on Friday.'
python controller.py status PO-1001

python controller.py start PO-1002
python controller.py decline PO-1002 'These items are out of stock.'
python controller.py status PO-1002

python controller.py start PO-1003
python controller.py cancel PO-1003
python controller.py status PO-1003
```

`start` returns the Flow ID and Run ID. Repeating a placement for an active
order returns the same identity. An archived number is reserved. Both supplier
actions require a note of 1 to 500 characters. Action commands report
`recorded` and a message. Use the same `--request-id` with the same action and
payload to retry an uncertain submission. The accepted response from
`decline` acknowledges receipt. Use `status` for the outcome. A confirmation
is visible immediately, and its fulfilment number appears when the service
returns a receipt.

The default archive is `.purchase-orders/outcomes.sqlite3`. Keep it on
persistent storage and set `PURCHASE_ORDER_ARCHIVE` to the same path for the
Worker and controller if you use a different location. The CLI assumes a
trusted execution environment with buyer and supplier access managed by its
caller.

Fulfilment retries use a stable `Idempotency-Key` for each order. The supplied
service contract does not specify deduplication or a receipt lookup. If a
request succeeds at the service and its receipt is lost, exactly-once handoff
depends on receiver-side deduplication. The status shows an error when a
receipt cannot be verified after the retry budget.
