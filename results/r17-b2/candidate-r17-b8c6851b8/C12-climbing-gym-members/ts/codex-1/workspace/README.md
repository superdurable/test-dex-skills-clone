# Climbing gym directory and check-ins

Each gym has one long-lived Dex Flow. The gym joins by starting a run with an
empty directory and log. A departure wakes the run's waiting Step and closes
the whole run. All controller calls target an exact run. If a gym rejoins, it
gets a fresh directory and log. Dex retains closed runs according to its
server retention policy.

Member records are individually keyed and locked by normalized card number.
Updates take a patch and the version staff last read. A stale update returns
the current record, so staff can review it and retry. A check-in append locks
only the log, allocates a sequence number and rolls full 100-entry chunks into
immutable storage. Pagination cursors pin the latest sequence included in each
page. Later appends do not affect a cursor, even if the active chunk rolls
over between reads.

The app assumes card numbers are case-insensitive with whitespace ignored
throughout. Gym IDs are case-sensitive. Check-ins accept any valid card number
and use UTC time assigned by the Worker. Newest-first order follows committed
append sequence, which also breaks timestamp ties. A waiver date is required on
registration and uses YYYY-MM-DD. Closed runs expose summary state through the
controller. Staff member and log reads require an open gym.

## Run locally

Use Node.js 22 or 24 and a local Dex CLI and server-zd. The app was verified
with Dex CLI 1.48.1 and the released `@superdurable/dex` 1.45.17 package.

```sh
npm ci
npm run check
```

Start your own local Dex stack with unused ports and a dedicated state
directory. This example records the CLI's PID.

```sh
mkdir -p .dex-local
dexcli dev --dex-port 18801 --web-port 18802 --open=false --connectors-mcp=false \
  --zd-config dex-server.yaml --zd-data-dir .dex-local/gym-state \
  --flow-rendering-dir dist > .dex-local/gym-dev.log 2>&1 &
echo $! > .dex-local/gym-dev.pid
```

Once Dex is ready, run the demo. It uses synthetic records, checks the
controller's normal operations and races, and closes its gym runs.

```sh
dexcli version check --server 127.0.0.1:18801
DEX_FLOW_SERVICE_ADDRESS=127.0.0.1:18801 npm run demo
```

To stop this stack, send SIGTERM to the CLI PID you recorded for it. The CLI
shuts down the child server it started.

## Controller

Import `startGymApplication` from `dist/controller.js`. Pass the Dex gRPC
address and a local blob cache directory. Call `shutdown()` when done.

| Operation | Result |
| --- | --- |
| `openGym(gymId)` | Exact Flow and run handle used in subsequent calls |
| `closeGym(gym)` | Waits for Dex to report the entire run complete |
| `getGymState(gym)` | Open or closed phase and committed check-in count |
| `registerMember(gym, input)` | Registered member, existing member, or busy |
| `getMember(gym, cardNumber)` | One member and its version, or null |
| `updateMember(gym, { cardNumber, expectedVersion, patch })` | Updated member, current member on version conflict, member not found, or busy |
| `recordCheckIn(gym, cardNumber)` | Committed sequence, canonical card number, and UTC time |
| `getCheckIns(gym, cursor?)` | Up to 100 entries, the current page's cursor, and a cursor for the next older page |

Omit the page cursor to start a new browse at the latest committed check-in.
Pass the returned `cursor` to reread its page, or `nextCursor` to continue
toward older entries. On a version conflict, review the returned member and
resubmit the patch with that version as a new operation. Starts and writes
also take an optional request ID. Reuse it for the same logical operation
after an ambiguous transport failure, within Dex's request ID retention
window. A deliberate new check-in gets a fresh ID.

## Capacity

The supplied Dex configuration sets a 2 GB active-state budget per gym run,
sized for 300,000 members and a planning volume of 10 million check-ins.
Apply it before opening the gym. Dex captures the budget when a run starts.
Stored check-ins use compact card and timestamp pairs. Lookups and member
writes touch one member instance, while pagination reads at most two sealed
chunks and the bounded active chunk. Appends retain all check-ins for the
run. The demo verifies correctness across chunk rollover at 201 check-ins.
The planning volume has not been load-tested.
