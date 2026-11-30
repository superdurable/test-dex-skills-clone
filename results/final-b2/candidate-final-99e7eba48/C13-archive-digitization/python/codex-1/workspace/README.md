# Archive digitization

Python 3.11+ and Dex Server are required. The SDK is the released `dex-python-sdk==1.45.16`; `uv.lock` pins its dependencies. The two service functions in `archive_flow.py` return fixed results immediately. No network service or UI is used by the application.

## Run locally

```sh
uv sync --default-index https://pypi.org/simple
dexcli visualize archive_flow.py --python .venv/bin/python --schema-version 2.0 --json --out definitions/archive
dexcli dev --open=false --connectors-mcp=false --flow-rendering-dir definitions --zd-data-dir .dex-data
# In another terminal:
.venv/bin/python controller.py worker
# In another terminal:
.venv/bin/python controller.py start collection-123 city-1 100
.venv/bin/python controller.py status collection-123
.venv/bin/python controller.py stop collection-123
.venv/bin/python controller.py status collection-123
```

Use `--server HOST:PORT` before the subcommand for a different server. Keep the server's data directory persistent across restarts, and restart the worker after the server is available. Flow IDs are permanent unique digitization IDs; retry the same start with the same facts and ID. Reusing an ID for different facts is rejected. The controller is a minimal trusted operator interface; it does not authenticate users. Stop is a cooperative action, not Dex's force-stop operation. A stop of an already closed or unknown Flow reports an error; inspect its retained status.

## Model and assumptions

One Flow owns one collection digitization. Two independently scheduled branches reserve and process boxes in ascending order. The start Step forks the branches and a join waits for both completion signals. Each branch commits its count with its completed box and waits on a durable one-minute Timer before reserving another. A stop RPC records durable intent and wakes both timers. Reservation and the stop RPC take the same short lock: a reservation committed before the stop is the current box and finishes; after the stop commits no further box is admitted. The processing Steps never hold that lock. Stopped-early means the branch completed fewer than the total boxes. The last box reports normal completion even if stop was requested during it. Counts and flags remain readable after completion. Missing counts and flags represent zero and false. Status can briefly show running while both branches are joining.

The requested services are fixed-result, instantaneous stand-ins. They are safe to repeat; a real integration must use the supplied stable `flow_id/kind/box` operation ID with a provider that durably deduplicates or can reconcile uncertain results. A server or worker can fail after an external effect but before Dex commits its result, so Dex alone cannot guarantee exactly-once effects at an arbitrary service. Processing timeouts and retry budget are set for the stated 5–20 minute service calls, but the stubs do not simulate that duration.

**Customer-wide rate-limit limitation:** the one-minute pause is enforced within each track of a single digitization. Separate digitizations for the same customer are not coordinated, including the gap between one digitization's last box and another's first. Until customer-level durable scheduling is implemented, an operator must ensure digitizations for a customer do not overlap and leave at least one minute between them. This is an explicit limitation of this delivery, not an enforced invariant.

The source graph is in `definitions/archive.json`. No connector is needed for the requested stand-ins. Provider credentials, external persistence, and a UI are intentionally absent. Open Flow and Step names are persistent protocol identifiers; keep them compatible when changing the worker.
