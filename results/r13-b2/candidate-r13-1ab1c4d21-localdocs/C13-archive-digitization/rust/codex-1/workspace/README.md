# City archive digitization

A Dex run owns one digitization. It starts two independent lanes, OCR and
color correction. Each lane admits one box at a time, commits its new
count after a successful service response, then waits on a Dex timer or its
own stop signal. A join closes the run after both lanes report their outcome.

Admission is a short durable step ordered against the stop RPC by a Dex
lock. A box counts as in progress once admission commits, including if a
Worker goes down before delivering the HTTP request. This gives stop and
restart a single decision point. The stop RPC sets one flag and wakes both
lanes. Admitted boxes drain using a stable provider reference for the
collection, lane and box number. Completed boxes are checkpointed in Dex.
An unresolved service error is reported separately from an archivist stop.

The city is one provider customer. This controller admits one active
digitization per Dex namespace. Each new run after a previous one waits one
cooldown interval before dispatching either first box, so it also respects
the pause across collections.

## Run it

Build with Rust and Cargo (the `dex-sdk` dependency is the released crates.io
package). The Dex protocol package uses `protoc` at build time.

```sh
cargo build --locked
```

Use the address of your Dex server. For an isolated local server, choose free
ports, use a fresh state directory under the project, and run the following
in a separate terminal. Keep that state directory when restarting Dex.

```sh
mkdir -p .local/dev-logs
dexcli dev --dex-port 58801 --web-port 58802 --zd-data-dir "$PWD/.local/dev-state" \
    --server-log-folder "$PWD/.local/dev-logs" --connectors-mcp=false --open=false
```

Set `DEX_SERVER_ADDRESS` in the Worker and controller terminals. Set
`DEX_TEST_SERVICES_URL` in the Worker terminal to the provided service base
URL if it is unset.

```sh
export DEX_SERVER_ADDRESS=127.0.0.1:58801
./target/debug/archive-digitization worker
```

Wait for the Worker to print `Worker ready`, then use these commands from
the controller terminal.

```sh
./target/debug/archive-digitization start C-17 12
./target/debug/archive-digitization status
./target/debug/archive-digitization stop RUN_ID
./target/debug/archive-digitization status
```

The controller accepts zero to 2,000 boxes. Empty collections complete without
calling either service. Use the returned `run_id` in the stop command.
Stop is a request to drain. `ended` becomes true after both lanes have
finished. Each lane reports
`boxes_done`, `active_box`, `stopped_early`, `completed`, and an optional
service `error`. A lane that finishes its last box while draining reports
`completed: true`. Status reads Dex directly and works with the Worker
offline. It shows the active or most recent collection.

The production cooldown is 60 seconds. The accelerated services in
[SERVICES.md](SERVICES.md) can be exercised with
`start C-17 12 --test-cooldown-seconds 2`. The setting is saved with that
digitization.
Each provider call has 22 minutes to return. Uncertain results retry for up
to four hours with the same reference. After retries are exhausted, the
lane reports an error and the other lane can finish or drain.

Collection IDs are stable identities for the underlying scans. A retry of
`start` for the latest collection with the same count returns its existing
run ID. Across runs, the same collection ID, service, and box number retain
the same provider reference. Use a new collection ID for different scans.
