# Purchase order process

Requires Python 3.11+, Dex Server and dexcli. Install with `python3 -m venv .venv` and `.venv/bin/pip install -r requirements.txt`. Start `dexcli dev --open=false --flow-rendering-dir definitions`, then run `.venv/bin/python controller.py worker` in another terminal. The controller defaults to `127.0.0.1:8801`; use `--server` before the command to change it.

```
.venv/bin/python controller.py start PO-123 supplier '100 widgets' --request-id request-123
.venv/bin/python controller.py confirm PO-123 'We will ship'
.venv/bin/python controller.py decline PO-123 'Out of stock'
.venv/bin/python controller.py cancel PO-123
.venv/bin/python controller.py read PO-123
```

Invoke the applicable action. `accepted_for_processing` means a message was queued, not that it won. Read the retained outcome to determine the winner. Reads return `waiting` until a decision commits. Order IDs cannot be reused; use the same request ID to retry the same start. Notes must contain non-whitespace and be at most 500 characters. Buyer cancellation needs no note. Confirmation wins when supplier channels are ready together; buyer cancellation follows both supplier channels in priority. The timer has priority over ready channels. Both external service functions return fixed values and make no network calls. This controller is a trusted local boundary; it does not authenticate or authorize buyers and suppliers.

## Timing limitations

Dex starts the duration timer when the waiting Step is registered, not when the start request is accepted. Worker unavailability or a delayed initial wait therefore shifts the deadline later. Also, if multiple messages are already queued when the wait is evaluated, Dex selects by channel priority, not the chronological order in which those messages were queued. Consequently this implementation does not guarantee the requested strict first-arrival rule in that situation. A timer and a message ready together select the timer. These limitations require an authoritative server-side ordering and deadline mechanism to resolve before production use.

The result Attribute is committed before the fixed fulfilment/close function runs. A confirmed outcome means the decision was made, not that fulfilment has completed. Real integration would need an idempotent provider and recovery of uncertain effects.

Regenerate the graph with `dexcli visualize purchase_order.py --python .venv/bin/python --json --out definitions/purchase_order` and check `valid` in the resulting JSON. For deadline testing use `dexcli flow skip-timer PO-123 --step-type AwaitSupplierAnswer --condition-index 0 --yes`; this exercises the real 48-hour timer without changing its duration.
