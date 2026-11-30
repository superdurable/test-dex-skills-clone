# City archive digitization

One Dex Flow represents a collection. Its start Step launches two independent
box loops, one per provider. Each loop commits its own progress after a verified
provider response. The next loop iteration waits on a durable 60-second timer
or its own stop notification. Both loops must exit before the Flow closes.

The controller starts a collection, requests a graceful stop, or reads both
progress records in one committed snapshot. The stop RPC atomically records
the request and wakes both cooldowns. A box is admitted when Dex starts its
first Execute attempt. That attempt's snapshot determines whether the box may
run, and retries use the same snapshot and provider reference. This lets a
previously admitted box finish even when a stop commits during a retry.

Collection IDs identify immutable box sequences. The controller uses a stable
Flow ID per collection and the providers receive a stable reference per
collection, service, and box. Each shared provider account is assumed to
schedule one collection at a time, with a minute between collections. If
providers scope rate limits separately, those accounts can work concurrently.

## Run

Build with Rust 1.97 or later using `cargo build --locked`. Run the worker
and the controller from this directory. Both use `DEX_SERVER_ADDRESS`, which
defaults to `127.0.0.1:8801`. The worker reads `DEX_TEST_SERVICES_URL` on
startup and prints its readiness and PID after Dex registers it.

With an existing Dex Server, start the worker in one terminal.

```sh
export DEX_SERVER_ADDRESS=127.0.0.1:8801
target/debug/archive-digitization worker
```

In another terminal with the same Dex address, use the collection ID for
all three controller commands.

```sh
target/debug/archive-digitization start C-17 20
target/debug/archive-digitization status C-17
target/debug/archive-digitization stop C-17
target/debug/archive-digitization status C-17
```

`start` returns the Flow ID and run ID. Repeating it with the same inputs
returns the same retained run. `stop` confirms that Dex recorded the stop
request or reports that the digitization already finished. Poll `status`
to see when each track finishes. Each track reports `boxes_done`,
`stopped_early`, `finished`, and `failed_box`. A track that runs out of
provider retries reports the first box whose completion it could not
confirm. Its sibling continues independently.

The controller can read status while the worker is offline and after the Flow
closes, for as long as Dex retains the run. Restart a worker with the same
Dex address and provider configuration. Keep the Dex Server's durable state
directory when restarting the server.

Run `scripts/check` to generate and validate the Flow Definition Graph,
check formatting and lints, and build the application. The worker automatically
publishes the generated definition when it is present.

For a local Dex Server, choose unused ports and a dedicated state directory.
For example, if ports 18801 and 18802 are free, run this in its own terminal
and set `DEX_SERVER_ADDRESS=127.0.0.1:18801` for the worker and controller.

```sh
dexcli dev -dex-port 18801 -web-port 18802 -zd-data-dir "$PWD/.local/dex-state" \
  -flow-rendering-dir "$PWD/.local/definitions" -open=false -connectors-mcp=false
```
