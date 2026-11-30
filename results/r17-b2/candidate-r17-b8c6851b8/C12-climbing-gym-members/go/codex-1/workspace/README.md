# Climbing gym directory and check-ins

One `GymFlow` run owns one gym's directory and check-in log. The opening Step initializes the run's storage and publishes its readiness. Staff use typed Dex RPCs to register a member, look up or patch a member, record a visit, and read a page. The closure RPC signals the waiting Step, which closes both collections together and completes the Flow. A returning gym starts a new run with empty collections.

The local Worker uses an embedded Pebble database as the sole owner of the records. A gym's full dataset can exceed Dex's default 64 MiB active-state limit, so Dex stores the lifecycle and the close signal. Each member is a run-scoped key. Each mutation takes a lock for its member card or its gym's log and persists the result and its operation ID in the same batch. Page reads seek by sequence into the run's log key range.

## Run locally

Use Go 1.24 or later and a compatible `dexcli` with `dex-server-zd`. Verification used `dexcli v1.48.1` and `dex-server-zd 0.1.37`. Go dependencies are pinned in `go.mod` and `go.sum`.

Start Dex in a terminal on available ports with its own state directory.

```sh
dexcli dev --dex-port 18801 --web-port 18802 --zd-data-dir ./gym-dex-state --connectors-mcp=false --open=false
```

Use the Dex gRPC address printed at startup. In a second terminal, download dependencies and run the controller.

```sh
go mod download
go run ./cmd/gymctl -dex 127.0.0.1:18801 -state ./gym-state demo
```

The demo starts a Worker, opens a gym, registers and looks up members, updates different members concurrently, and retries one stale same-member edit. It records visits, reads all pages of a fixed log view, appends another check-in, and confirms the original page stays identical. It closes the gym, checks that both collections reject access, and rejoins the same gym with empty collections. The command prints the run handles, the updated member, the page sizes, and the latest check-in.

Run the source checks with:

```sh
go vet ./... && go build ./... && dexcli visualize gym/flow.go --json --out -
```

## Controller contract

Start one Worker with `gym.StartApplication`. Each concurrent desk can use the application's controller or call `gym.ConnectController` with the same Dex address and its own cache directory. The local Worker must keep its state directory across restarts. It owns the embedded database exclusively and serves the `climbing-gym` task queue.

| Action | Go controller call |
| --- | --- |
| Join the chain | `OpenGym(ctx, gymID, operationID)` returns a ready `GymRun`. |
| Read run status | `Status(ctx, run)` uses the exact run. |
| Register and look up members | `RegisterMember(ctx, run, registration)` and `GetMember(ctx, run, cardNumber)`. |
| Edit a member | `UpdateMember(ctx, run, update)` takes the revision from the member read and applies the supplied fields. A stale revision returns `ErrStaleRevision`. Reread the member and retry the intended patch. |
| Record a visit | `RecordCheckIn(ctx, run, visit)` accepts a registered card and assigns the timestamp and sequence. |
| Read the log | `ListCheckIns(ctx, run, "")` opens the newest page. Pass its `Cursor` to repeat that page or its `NextCursor` to read the next older page. An empty `NextCursor` ends the traversal. |
| Leave the chain | `CloseGym(ctx, run)` waits for the Flow to complete. |

Use bounded contexts. Use a unique operation ID for each logical mutation and reuse it with the same payload after a transport failure. Successful member mutations are deduplicated within a run by card and action. Successful check-ins are deduplicated within the run. Open and close use Dex request identities.

Card normalization removes all Unicode whitespace and uppercases the remaining characters. Registering an existing normalized card returns a duplicate error. Card numbers are immutable within a membership. The waiver is a required calendar date in `YYYY-MM-DD` format. The Worker records check-in times in UTC in acceptance order. If its clock moves backward, it uses the preceding check-in time, with sequence breaking ties.

Closure retains the old run's records on disk and disables normal access to them. A later join opens a fresh run. The controller is a trusted local SDK client.
