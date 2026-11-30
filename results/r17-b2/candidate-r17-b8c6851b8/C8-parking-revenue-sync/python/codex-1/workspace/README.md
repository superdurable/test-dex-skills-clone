# Parking treasury sync

One `ParkingSyncAgreement` Dex Flow owns each agreement. Its Flow ID is the
agreement ID used by the meter and ledger services. The controller starts it
with a fixed export count. A durable timer schedules export 1 six hours after
the Dex start time. Each scheduled occurrence advances the deadline by six
hours and dispatches a separate export branch. The operator can instead
dispatch or skip the next export through a typed RPC, which resets the deadline
to six hours after the action. A shared state lock serializes these decisions.
The RPC replaces only the scheduling Step. Any booking already under way
continues independently.

Each export reads its numbered meter period, then uses a stable ledger reference
and the same amount for all booking attempts and operator retries. After three
failed booking attempts, a recovery Step records the export and the reason in
Dex. The operator can retry or skip that numbered failure. The agreement
completes when all numbered exports have been booked or skipped. A committed
Dex Attribute supplies counts and pending failures, including after completion
while Dex retains the run.

The preexisting services are called directly over HTTP as specified in
[their contract](SERVICES.md). The command-line controller is the operator
interface. Access to Dex is the operator trust boundary.

## Run the worker and controller

Install with Python 3.11 or newer from this directory.

```sh
python -m venv .venv
. .venv/bin/activate
python -m pip install .
```

Set `DEX_TEST_SERVICES_URL` to the provided services URL in the worker's
environment. The worker and controller use `DEX_SERVER_ADDRESS` for the Dex
gRPC address, defaulting to `127.0.0.1:8801`. A global `--dex-address` before
the subcommand overrides it. Start the worker in a terminal and wait for its
ready message.

```sh
parking-sync worker
```

Use the controller from a second terminal with the same Dex address.

```sh
parking-sync start city-meters 360
parking-sync status city-meters
parking-sync run-next city-meters
parking-sync skip-next city-meters
parking-sync retry-failed city-meters 12 --recovery-round 0
parking-sync skip-failed city-meters 13 --recovery-round 0
```

`start` returns the Dex run ID. The status command returns JSON with the next
deadline, the number of exports dispatched or skipped (`scheduled`), the
number settled (`done`), booked and skipped counts, in-flight count, and
numbered failures with their reason and ledger reference. Failure round
zero is the initial set of tries. Use the round shown in status to target a
specific failure. Exit status 1 indicates a rejected action or command error.
Each mutating command accepts `--request-id`. Reuse the same ID and arguments
to repeat a command whose response was lost while Dex retains the request.
On a command error the controller prints the ID it used.

## Operating assumptions

- Each agreement ID identifies one agreement for the lifetime of its ledger
  references. An ordinary timer advances from its stored deadline, even if the
  worker was unavailable when it was due. The timer uses whole-second
  precision. An operator action takes the next unclaimed export at the time
  Dex processes the action.
- The meter service owns period boundaries and provides one total per export
  number. Skipping an export drops that numbered period. A retry of a failed
  export leaves the future schedule unchanged.
- Operators discover failures through `status`. Retry starts a fresh set of up
  to three booking attempts. In case of a transport error with an unknown
  booking outcome, retrying the same reference lets the ledger return the
  original result if it applied the booking. A skip ends further attempts and
  does not reverse an existing ledger entry.

## Verification

Render and validate the Flow definition with `dexcli` 1.48.1.

```sh
mkdir -p .local/flows
dexcli visualize parking_sync/agreement.py --json --python .venv/bin/python --out .local/flows/parking-sync
python -c 'import json; assert json.load(open(".local/flows/parking-sync.json"))["valid"]'
```

Verified with an isolated Dex development server and the provided HTTP
services. The run exercised the durable timer through Dex's skip-timer test
API, operator dispatch and skip, three ledger rejections per failure round,
a successful later booking while two decisions were pending, stale decision
rejection, retry and skip of separate failures, and reading closed state.
Agreement `parking-verification-3d857c20b9` finished with three bookings and
two skips (run `01a22a8b-fcf2-70a5-9adc-5c7c7bedf03c`).
`parking-restart-verification-d258e04a77` finished with two bookings after
worker replacement (run `01a22a8c-b165-7015-923b-3e577756ae11`). A separate
run verified start and action replay after completion. The private Dex
development stack used Dex Web at `http://127.0.0.1:53831` during testing
and was shut down afterward. Testing used accelerated timers and ledger
responses up to 20 seconds.
