# Archive digitization

One Dex Flow owns one digitization. It starts an OCR branch and a color correction branch together. Each branch admits one box, calls its service, commits the count, and waits one minute before admitting the next box. A stop RPC atomically records the request and wakes both cooldowns. Each branch checks for stop under the same lock it uses to admit a box. Once admission commits, the branch owns that box and drains it, including any retries. The Flow closes after both branches end.

Each service and box has a stable reference. A request can be retried with that reference if a restart interrupts the response or Dex commit. The provider returns the original result for a repeated reference. Dex stores the progress and resumes from the latest committed state. A provider failure is recorded on its branch after retries are exhausted, while the other branch can finish independently.

## Assumptions

- A collection ID identifies one digitization, and boxes are numbered from 1. A collection can contain zero boxes.
- The service URL and collection IDs are stable across restarts. The service contract has no customer field. Submit one active collection at a time per service customer, leaving at least a minute between the previous collection's last service call completing and the next collection starting.
- A box counts as in progress when its admission commits. This gives concurrent starts and stops a durable ordering, including when a worker restarts between admission and the HTTP request.

## Install and run

Install into an activated Python 3.11 or newer environment.

```sh
python -m pip install .
```

Set `DEX_SERVER_ADDRESS` to the Dex gRPC address if it differs from
`127.0.0.1:8801`. Set `DEX_TEST_SERVICES_URL` to the supplied services base
URL before starting the worker. With the Dex Server ready, run the worker
in its own terminal.

```sh
archive-digitization worker
```

After the worker reports readiness, use the controller from another terminal.

```sh
archive-digitization start C-17 42
archive-digitization status C-17
archive-digitization stop C-17
archive-digitization status C-17
```

`start` returns the Flow and run IDs. Repeating the same start returns the
existing run. A different box count for that collection is rejected.
`stop` returns the current state after Dex records the request. If a box
is still processing, check `status` again after it finishes. The state
includes each service's completed count, current box if admitted, and
early-stop flag. A service rejection or an exhausted retry budget shows
as `failed` on that branch. A box with an uncertain provider outcome
does not increment the count.

Keep Dex's durable server state across restarts. Completed progress remains
readable for the configured Dex run retention period. The workers and CLI
can use a disposable local blob cache.

Render and validate the Flow definition with
`dexcli visualize archive_digitization/process.py --json`.
