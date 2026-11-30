# Ambulance incident

A single `AmbulanceIncident` Flow owns an incident. Its start input contains the incident number and free-text address. There are no subsequent human actions: stations answer automatically. The controller starts the Flow, waits for completion, and reads its retained Attributes. No UI or real external service is included.

The Flow forks three geocoders. A failed provider is retried three times and then counted as failed; the first successful result advances the process and cancels all other lookup Steps. If all three fail the Flow fails. It then forks requests to the five stations returned by the directory, accepts the first two committed answers, cancels the other requests, and starts both dispatches concurrently. Late results cannot change the selected crews. Each dispatch uses a SHA-256 reference derived from the stable Flow ID, station, and crew, so retries use the same reference. Each successful dispatch is stored separately, then the final pair is recorded. The incident number determines the Flow ID; the complete input determines the request ID. Identical starts attach to the same run, while a different address for an existing incident is a conflict.

The service functions in `dispatch_flow.py` return fixed results. The station directory supplies a fixed ranking; it is not a real distance computation. The stub dispatch function performs no real dispatch and does not implement a persistent deduplication service. The cancellation helper checks Dex cancellation at 100 ms intervals and cancels the local adapter coroutine. A real provider adapter must actually abort or withdraw its remote request, handle cancellation and worker loss, and provide whatever durable request identity and reconciliation the external system requires. Cancellation of a Dex Step alone cannot guarantee that a remote request has ended; those guarantees and the dispatch service's deduplication must be verified against real services before operational use. A dispatch timeout is retried with the same reference; after the bounded retry budget the Flow fails and any separately confirmed dispatch remains visible in `dispatch-one` or `dispatch-two`.

## Run locally

Requires Python 3.11+, Dex CLI and its local server. Install the released SDK from PyPI:

```sh
python3.12 -m venv .venv
.venv/bin/pip install -i https://pypi.org/simple -e .
PATH="$PWD/.venv/bin:$PATH" dexcli visualize dispatch_flow.py --schema-version 2.0 --json --out definitions/ambulance
dexcli dev --open=false --connectors-mcp=false --flow-rendering-dir definitions --zd-data-dir .dex-data
```

In another terminal, using the server address printed by `dexcli dev`:

```sh
.venv/bin/python controller.py INCIDENT-123 '123 Main Street' --server 127.0.0.1:8801
```

The command prints the Flow and run IDs, then reads the location, provider, status, and dispatched crews. Dex Web can inspect the same Flow while it runs. The controller uses a bounded wait; if it times out the Flow remains durable and may be inspected or the same command retried. The local worker runs for the lifetime of the command, so keep a worker running to process other active incidents.

For source verification, run the visualize command above and `.venv/bin/python -m compileall -q dispatch_flow.py controller.py`. The SDK and CLI must remain compatible with the server; this example was checked with Python SDK 1.45.16, dexcli 1.48.0 and server-zd 0.1.37.
