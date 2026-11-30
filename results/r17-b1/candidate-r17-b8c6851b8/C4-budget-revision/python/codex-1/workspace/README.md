# Regional budget revision

One Dex run represents one quarterly revision round. All rounds use the same
Flow ID because they modify the same sheet. Dex admits a new run only after
the active round closes. Keep the run ID to read that quarter's report.

The start Step schedules one approval Step per department and one spreadsheet
consumer. Approval Steps publish their results to a durable Channel. The
consumer takes one result at a time. A passed check starts a dedicated chain
of open, compute, and save Steps. The chain returns to the consumer only after
a terminal outcome, so the next draft opens against the latest saved sheet.
No shared in-process lock is needed.

Each provider Step has its own two-attempt retry policy and failure route.
An obsolete compute response goes directly to the withdrawn outcome. The
consumer and its downstream Steps are the only writers of the report
Attribute. The final Step returns the same report as the Flow output.
Application timestamps use UTC. An approval failure has null application
timestamps because it never entered the spreadsheet sequence.

The approval and spreadsheet endpoints are the HTTP services in
[SERVICES.md](SERVICES.md). Requests carry a stable idempotency key per run,
department, and stage. The documented failure responses have no effect.
Preventing duplicate or late writes after a lost response or Worker crash
requires provider support beyond the documented endpoints.

## Install and run

Use Python 3.11 or newer and a running Dex Server. The project was verified
with Python SDK 1.45.18, dexcli 1.48.1, and server-zd 0.1.37 using protocol 7.

```sh
python3 -m venv .venv
. .venv/bin/activate
python -m pip install .
export DEX_SERVER_ADDRESS=127.0.0.1:8801  # Use the address of your Dex Server.
# DEX_TEST_SERVICES_URL must be set to the provided service URL.
budget-revision worker
```

The worker prints its PID once connected. Leave it running to process rounds.
If you need an isolated local Dex Server, use `dexcli dev` with unused
`--dex-port` and `--web-port` values and a separate `--zd-data-dir` under
this directory. Record the PIDs of processes you launch.

Run the controller in a second terminal with the same Dex address.

```sh
budget-revision start 2026-Q4 - <<'JSON'
[
  {"department": "Marketing", "amount_usd": 1250.50},
  {"department": "Operations", "amount_usd": -500}
]
JSON
budget-revision status
budget-revision report --wait 60
```

`start` also accepts a JSON file path. Save the returned `run_id`. Both
`status --run-id RUN_ID` and `report --run-id RUN_ID` read that exact run
while Dex retains it. The status includes pending departments and any
application stages already committed. A pending department may be awaiting
approval or waiting for the spreadsheet to become available. The report
prints the final JSON with a UTC start and finish for each application that
entered the spreadsheet sequence. A report wait that expires returns exit
code 2. Rerun it with the same run ID to continue waiting.

Submit one immutable list per quarter and use the same quarter and file if
you need to repeat the latest start after a lost response. Dex deduplicates
that start while it remains the latest run. A new quarter is admitted only
after the previous run closes. Use the report commands to revisit a prior
quarter.

The maximum round size is 999 departments with Dex's default active-Step
limit of 1,000. For all approvals to run concurrently, configure total
available worker slots at least equal to the department count plus one for
spreadsheet work. `worker --slots N` sets the per-worker limit, which is
capped by the server. Start additional workers when the per-worker cap
requires it.

## Source check

```sh
python -m compileall -q budget_revision
mkdir -p .dex/definitions
dexcli visualize budget_revision/round_flow.py --json --out .dex/definitions/budget-revision
```
