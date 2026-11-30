# Archive digitization

Python 3.11+, `dex-python-sdk` 1.45.17 and dexcli 1.48.0. One Flow owns a collection run; its OCR and color branches advance independently and join after both finish. Progress is retained in Dex Attributes. A short reservation Step and the stop RPC take the same lock: a reservation committed before stop represents an in-flight box, and no reservation can commit after stop. Service execution is a separate Step, so stop does not cancel it. The one-minute wait is a durable Timer, interruptible by stop. There is no wait after the final box. A unique customer/collection pair identifies a digitization, and reuse is disallowed while Dex retains that identity.

The service functions return fixed results immediately. Their operation IDs are stable across retries. A real integration must enforce idempotency using those IDs, including when a service succeeds but the Worker or server fails before Dex commits the result. Dex alone cannot guarantee exactly-once external effects. A real service call must have a bounded timeout and appropriate heartbeats; do not substitute a blocking call on the async Worker event loop. The stub is synchronous and immediate.

The pause is enforced per branch **within one collection**. If the same customer can have multiple digitizations running concurrently, they must be serialized outside this sample, including the one-minute interval across collection boundaries; this controller does not enforce a customer-wide quota. Also preserve server storage and the Flow identity/retention policy: deleting its history and starting the same ID again loses the deduplication guarantee. The service stubs do not test the 5–20 minute external-call scenario.

## Run locally

```sh
python3 -m venv .venv
.venv/bin/pip install -r requirements.txt
PATH="$PWD/.venv/bin:$PATH" dexcli visualize digitization.py --schema-version 2.0 --json --out definitions/digitization
dexcli dev --open=false --connectors-mcp=false --zd-data-dir "$PWD/.dex-data" --flow-rendering-dir "$PWD/definitions"
```

Use the server address printed by `dexcli dev` (it selects another port if 8801 is busy). In separate terminals:

```sh
.venv/bin/python controller.py --server localhost:8801 worker
.venv/bin/python controller.py --server localhost:8801 start city collection-1 25
.venv/bin/python controller.py --server localhost:8801 status city collection-1
.venv/bin/python controller.py --server localhost:8801 stop city collection-1
```

`start` takes customer ID, collection ID, and a box count from 1 to 2,000. IDs identify the same run across controller/server restarts. Use a new collection ID for a new digitization. Repeating the same start uses the same request identity; a different box count is a conflicting request. `status` returns each branch's completed count, in-flight box, finished flag, and stopped-early flag. Immediately after start, state may be null until the first Step commits; immediately after stop, a branch may still be finishing. Stop is an RPC, not Dex's force-stop operation. The CLI is a local demonstration boundary and does not authenticate archivists; protect a deployed boundary and Dex Server separately.

The source graph is validated with the visualize command above. Keep `.dex-data` on durable storage and do not delete it on server restart. `.dex-blob-cache` is a local SDK cache, not the authority. The sample uses no real provider credentials or connectors.
