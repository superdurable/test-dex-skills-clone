# Parking treasury sync

Each agreement is one Dex Flow. The scheduler waits on a durable Timer or an
operator command. It advances the export number and records the next deadline
before starting the export's independent collection and booking Steps. Scheduled
deadlines advance from the previous deadline. Run-now and skip-next commands
instead advance from when Dex admitted the command.

Dex stores the counters, deadline, and unresolved failures. The meter service
owns the takings for each numbered period. The ledger owns bookings and
deduplicates by a stable reference per agreement and export number. The Flow
reads the amount once per successful collection and passes that committed
amount to every booking attempt and manual retry. Exhausted retries record the
failure against that export. The last resolved export closes the agreement.

## Run

Build with Go 1.24 or newer. Run the worker and controller from a writable
directory. They create temporary local SDK cache directories. Dex holds
the durable state.

```sh
go build -o parking-sync .
export DEX_SERVER_ADDRESS=127.0.0.1:8801
./parking-sync worker
```

Set `DEX_TEST_SERVICES_URL` in the worker's environment to the provided
services' base URL. Keep the worker running and use a second shell with the
same Dex address for the controller.

```sh
./parking-sync start city-meters 360
./parking-sync state city-meters
./parking-sync run-now city-meters 1
./parking-sync skip-next city-meters 2
./parking-sync retry-failed city-meters 1 1
./parking-sync skip-failed city-meters 3 1
```

The example recovery commands apply when those export numbers and rounds
appear in `failed_exports`. Each command targets the export you saw in
state, so a command for an old slot or failure round cannot affect a newer
one. For the next scheduled slot use `dispatched + 1` while `next_due` is
present. Commands print JSON acknowledgements. Read state again to see
the resulting work and any failure reasons. Dex accepts the start before
the worker initializes the counters and deadline.

`done` counts booked and skipped exports. `dispatched` counts slots already
consumed by the schedule, including exports in flight or waiting for
operator action. An agreement completes when `done` reaches `export_count`.
Use a fresh, permanent agreement ID for each contract.

## Operating assumptions

The first automatic export is six hours after agreement start. A skipped
slot consumes that numbered period. Later exports read their own numbered
periods from the meter service. Retrying a failed export gives that export
a fresh three-attempt booking budget and leaves the schedule anchored where
it was. The controller's state output is the on-call failure queue.

The ledger guarantees that an HTTP 422 means the call booked nothing.
A network interruption can leave a booking result unknown. A retry uses
the same reference so the ledger can return any existing booking. Skipping
an uncertain result ends local processing and cannot reverse a booking
the ledger already accepted.

Render and check the Flow definition with the installed Dex CLI.

```sh
dexcli visualize agreement/flow.go --json --out -
```
