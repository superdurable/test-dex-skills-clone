# Shelter adoptions

An `AdoptionApplication` Flow owns the application and its outcome. It starts or claims a top-level `HomeVisit` Flow, then watches that visit's exact Dex run. A home visit owns its booking, status checks, cancellation, and 21-day Dex timeout. The provided service owns the actual visit.

Application visit numbers are derived as `adoption-<application_number>`. A partner can start any visit by number. To share an application visit, supply its exact application number, applicant, and animal. Applications follow the visit run they claim. A visit team retry is a fresh run under the same visit number, with a fresh booking reference, and does not replace a run already claimed by an application. A failed home visit declines the application. A visit with no pass or fail, including one stopped by staff or one that hits its deadline, closes the application as `visit_incomplete`.

A counselor submission is received when Dex stores it. The final decision is committed after a two-second durable arbitration window. A terminal visit result gets the same window. In each case, a withdrawal admitted before that commit takes priority. Later withdrawals return the existing final state. A withdrawal is shown as `withdrawing` while cleanup runs and as `withdrawn` after cleanup. `stopped_visit_number` records a confirmed visit cancellation, when one was needed.

## Run the worker and controller

Install the project from this directory with Python 3.11 or later.

```sh
python -m venv .venv
. .venv/bin/activate
python -m pip install .
```

Use a running Dex server and the supplied value of `DEX_TEST_SERVICES_URL`.
Set `DEX_ADDRESS` to the server's gRPC address. Its default is `127.0.0.1:8801`.
Each worker process uses a separate local SDK cache. Set `DEX_BLOB_CACHE`
to change its parent directory.

If you need a local server, choose two free ports, use a fresh state directory,
and record its PID. The following ports are examples. Wait for Dex to announce
readiness before starting the worker.

```sh
mkdir -p .dex-local
dexcli dev -dex-port 18801 -web-port 18802 -open=false -connectors-mcp=false \
  -zd-data-dir "$PWD/.dex-local/state" >.dex-local/dex.log 2>&1 &
echo "$!" > .dex-local/dex.pid
export DEX_ADDRESS=127.0.0.1:18801
shelter worker >.dex-local/worker.log 2>&1 &
echo "$!" > .dex-local/worker.pid
```

Once the worker reports ready, run the controller from the same environment.
Commands return JSON. State reads work with the worker offline while Dex
retains the runs. The worker polls every 30 seconds by default. Set
`DEX_VISIT_POLL_SECONDS=1` before starting the worker for the accelerated
test service.

```sh
shelter start-application A-123 "Dana Hale" "Pepper"
shelter application-state A-123
shelter decide A-123 approved    # Once the state is awaiting_counselor.
shelter decide A-123 declined    # The other counselor decision.
shelter withdraw A-123

shelter start-visit V-37
shelter visit-state V-37
shelter stop-visit V-37
shelter retry-visit V-37 --request-id retry-1
shelter visit-state V-37 --run-id OLD_RUN_ID
```

Use a fresh request ID for each intentional visit retry. Dex deduplicates
resends of the latest start that reuse its request ID. Retry is available
once the previous run closes. The
controller returns the new run ID. A withdrawal or stop command can return
while provider cleanup is pending. Read state again to see the final outcome.

When done with processes you started yourself, send a signal only to their
recorded PIDs. Stop the worker before your local server.

## Check the Flow definitions

```sh
mkdir -p .dex-local/definitions
dexcli visualize shelter/adoption.py --json --out .dex-local/definitions/AdoptionApplication
dexcli visualize shelter/home_visit.py --json --out .dex-local/definitions/HomeVisit
python -m compileall -q shelter
```

The visit's 21-day timeout is enforced by Dex even if a worker is offline.
Staff stops and application withdrawals use the visit's cancellation action,
which waits for the provider to confirm the visit is no longer scheduled.
