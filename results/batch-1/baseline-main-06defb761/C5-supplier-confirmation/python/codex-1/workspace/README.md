# Purchase order process

Python 3.12 and a compatible Dex Server are required. Install the released SDK:

```sh
python3.12 -m venv .venv
.venv/bin/pip install -r requirements.txt
dexcli dev -open=false -connectors-mcp=false
```

In another terminal keep the worker running, and use the controller in a third:

```sh
.venv/bin/python controller.py worker
.venv/bin/python controller.py start PO-123
.venv/bin/python controller.py confirm PO-123 --note 'Ready to ship'
.venv/bin/python controller.py decline PO-123 --note 'Out of stock'
.venv/bin/python controller.py cancel PO-123
.venv/bin/python controller.py state PO-123
```

Only one action decides a waiting order. `state` reads retained Dex Attributes even after closure; delivery is the fixed result of the fulfilment or closure function. Reuse of an order ID is disabled. No authentication is implemented in this local controller; a real boundary must authorize suppliers and buyers. The fixed service functions have no real external effects.

## Important limits

This is a partial implementation of the requested ordering semantics. Dex serializes the competing locked RPCs; it does not provide a common trusted arrival timestamp or a way to identify two independently submitted calls as simultaneous. The first RPC to acquire the lock wins, so an exact confirmation/decline tie is not guaranteed to favor confirmation, and lock contention or worker delays can change the ordering of arrivals. The deadline check uses the worker clock at handler execution, so an answer submitted before the deadline but processed after it can be cancelled. The timer is durable, but the recorded cancellation and closure require a running worker. A production implementation needs a trusted, durable ingress ordering and a defined tie arbitration protocol before it can satisfy those rules.

Dex retains closed runs only for the server's configured retention period (the local server defaults to seven days). Configure durable retention or a separately owned permanent outcome archive to make outcomes readable for the required lifetime. Worker clocks must be synchronized. Replace the fixed functions only with idempotent service calls and recovery keyed by the order ID.
