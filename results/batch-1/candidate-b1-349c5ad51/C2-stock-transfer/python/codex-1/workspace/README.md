# Warehouse transfer

Python 3.11+ and `dex-python-sdk==1.45.17` are required. The transfer ID is a caller-chosen stable, unique ID. Repeating the same start with the same ID and request returns the same run; a different request for that ID is rejected. The only user actions are starting a transfer and reading its state. The worker executes the automatic stages and recovery.

```sh
python3 -m venv .venv
.venv/bin/pip install -r requirements.txt
# Terminal 1; note the server address printed by dexcli.
dexcli dev --open=false --connectors-mcp=false --flow-rendering-dir .dex --zd-data-dir .dex/data
# Terminal 2; replace the address if dexcli selected another port.
.venv/bin/python controller.py --server 127.0.0.1:8801 worker
# Terminal 3
.venv/bin/python controller.py --server 127.0.0.1:8801 start transfer-1 west east widget 5 --note 'restock'
.venv/bin/python controller.py --server 127.0.0.1:8801 status transfer-1
```

`available_units` is a fixed read returning 100; `warehouse_operation` is a fixed successful no-op. They make no network calls and do not persist or simulate inventory. The four operation numbers correspond to dispatch note, source debit, arrival note, and destination credit. The transfer's status and request are stored as Dex Attributes. Before the first step commits, status reads as `in progress`. During reversal it remains `in progress`, and after reversal it is `failed`. An exhausted reversal also reports `failed` with an explicit unconfirmed-reversal detail.

Each forward stage has a one-hour Dex retry budget; recovery has one shared one-day retry budget, and compensates in reverse order. Each retry uses the same reference per transfer, stage, and direction. After an uncertain forward result, recovery repeats that operation with its original reference before undoing it. This approach requires a real warehouse to deduplicate the same reference atomically and return a definitive result when replayed, to honor ordering between an original call and its reversal, and to perform each inverse correctly. A replay can itself remain unavailable, and a late in-flight call can otherwise race a reversal. Idempotency alone does not establish whether a timed-out call happened or order different references. The fixed functions do not demonstrate these provider guarantees. When recovery cannot establish them within its budget, the state says reversal is unconfirmed; restoration cannot be promised during a prolonged outage.

A separate stock read also cannot prevent other transfers or warehouse activity from consuming stock between the check and debit. A real implementation must provide an atomic conditional debit or a reservation held through the transfer to enforce the stock invariant under concurrency; the fixed-result functions provide no such mechanism. The check itself retries for one hour, then fails without attempting changes. Dex's retry `total_duration` controls when another attempt can start; a running attempt is not cut short by that budget, and queue time before a worker takes a step is excluded, so it is not a strict wall-clock deadline. Individual attempts are bounded by the Step method timeout, and real warehouse calls must also enforce their own bounded timeouts and honor cancellation.

To validate the graph, use Python 3.11+ on PATH:

```sh
PATH="$PWD/.venv/bin:$PATH" dexcli visualize transfer.py --schema-version 2.0 --json --out .dex/transfer
.venv/bin/python -m py_compile transfer.py controller.py
```
