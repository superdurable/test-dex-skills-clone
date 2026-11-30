# Warehouse transfer prototype

This is a Python 3.12 application using the released `dex-python-sdk==1.45.17`. One `StockTransfer` Flow owns each transfer. Staff start it and read its durable status using `controller.py`; there are no other user actions or UI. The fixed warehouse functions are in `transfer.py`: the stock check returns 100 and mutations return successfully without changing a real system. A transfer ID must be globally unique and never reused for different input. The optional note is carried in the transfer input.

## Run locally

```sh
python3.12 -m venv .venv
.venv/bin/pip install -r requirements.txt
dexcli visualize transfer.py --python .venv/bin/python --schema-version 2.0 --json --out definitions/stock-transfer
dexcli dev --open=false --connectors-mcp=false --flow-rendering-dir definitions --zd-data-dir .dex-data
```

In another terminal, keep the worker running:

```sh
.venv/bin/python controller.py worker
```

In another terminal:

```sh
.venv/bin/python controller.py start transfer-001 --product widget --source west --destination east --quantity 5 --note 'restock'
.venv/bin/python controller.py state transfer-001
```

The worker must remain running to execute work after the start command exits. Set `--server` on each command if the server is not at `localhost:8801`. A status of `failed` with detail `Reversal incomplete; operator intervention required` means restoration is unconfirmed.

## Model and integration limits

The four forward Steps and their reverse Steps have separate stable references, derived from the non-reusable Flow ID. A failed forward Step enters its own reversal first because it may have taken effect before timing out, then proceeds backwards. Each reversal is sent both its own reference and the forward reference. The initial status is `in progress`; invalid requests or stock below the requested quantity are refused before any mutation. The stock check itself is read-only. A failed stock check is marked failed rather than being mistaken for insufficient stock.

This is a prototype, not a complete guarantee of the requested failure behavior:

* Dex retry total duration is checked after an attempt fails, rather than enforcing a hard deadline. An attempt or queue delay can extend it beyond one hour. Each reversal currently gets its own one-day retry budget rather than a single day for all reversals. A reversal exhausting its budget stops the remaining reversal sequence. Durable watchdogs and a coordinated recovery deadline are needed for the exact requested timing and recovery semantics.
* Deduplicating an operation reference does not reveal whether a timed-out operation took effect. Reversing the uncertain operation safely requires the real warehouse to atomically resolve the forward reference and undo it only if applied, fencing any late forward completion. Merely issuing an inverse with a separate deduplication reference is insufficient. The no-op stand-ins cannot demonstrate that contract.
* The read-only availability check followed by removal is not atomic across concurrent transfers. The real system must provide a reservation/conditional operation with suitable isolation to guarantee that stock is not oversold; that capability is not implied by reference deduplication. The stub always returns a fixed balance.
* The functions are synchronous no-ops; real adapters need bounded calls and provider-specific error handling. The fixed stubs cannot validate timeout, deduplication, recovery, stock or ledger invariants. Failure outcomes need a real integration exercise before use.

The local demonstration assumes one transfer per unique ID, no competing stock changes, and that the warehouse integration eventually provides the atomic conditional/fencing behavior above. No connector or external service is used. Dex Web is for local inspection; the controller is the requested minimal entry point.
