# Regional budget revision

One Dex run handles one quarter's revision round. It starts one approval Step per
department and one spreadsheet consumer. Approval Steps publish their results as
they finish. The consumer takes one result at a time and only takes another
after the previous adjustment is saved, failed, or withdrawn.

Opening, computing, and saving are separate durable Steps with two attempts
each. The approval check also has two attempts. A compute response of
`obsolete` ends that adjustment as withdrawn. The round keeps each
department's progress and timestamps in Dex and returns the completed report.
The spreadsheet service owns the budget figures.

The application uses one Flow ID for the shared sheet. Dex rejects a new round
while the sheet already has a running round. A read-only RPC selects a run for
state and report reads, including retained closed runs.

## Run the application

Install Python 3.11 or later and the pinned dependencies.

```sh
python3 -m venv .venv
.venv/bin/python -m pip install -r requirements.txt
```

With Dex running, set `DEX_TEST_SERVICES_URL` to the provided services URL and
`DEX_SERVER_ADDRESS` to Dex's gRPC address (the default is
`127.0.0.1:8801`). Start the Worker in a terminal and wait for its ready message.

```sh
.venv/bin/python controller.py worker
```

Put one adjustment per department in a JSON file. Positive and negative
amounts are accepted.

```json
[
  {"department": "Marketing", "amount_usd": 1200},
  {"department": "Operations", "amount_usd": -450}
]
```

From another terminal, use the controller.

```sh
.venv/bin/python controller.py start 2026-Q4 adjustments.json
.venv/bin/python controller.py state
.venv/bin/python controller.py report
```

Starting is the only write action finance staff need to take. The start command
prints the run ID. Use `state RUN_ID` or `report RUN_ID` for a specific
retained run while a Worker is online. With no run ID, both commands read the
latest round directly from Dex. The report command prints JSON once all
departments have a terminal outcome. Redirect its output to a file to archive
it beyond the Dex Server's retention period.

## Operating assumptions

- A quarter identifies one submission. If the start response is lost, repeat
  the same quarter and file before submitting a later quarter. Dex matches
  repeated starts against the latest run. Finance submits each quarter once.
- The application start time is when the adjustment takes the spreadsheet lane.
  The finish time is when its save, failure, or withdrawal is recorded. These
  times use UTC. An approval failure leaves both application timestamps null.
- A failed or withdrawn draft is abandoned. The service contract uses the
  department as the draft reference and provides no discard endpoint.
- All approval Steps are scheduled together. Size the Worker pool to run one
  check per department, plus a Step slot for the spreadsheet lane and RPC
  capacity for history reads. The controller accepts up to 999 departments
  under Dex's default per-run limit of 1,000 active Steps.
- Each request includes a stable `Idempotency-Key` for its Dex Step execution.
  The service contract does not document deduplication or a way to look up an
  uncertain write. A documented HTTP 503 is safe to retry. Exactly-once writes
  after a lost success response depend on provider support.

## Validate the Flow definition

```sh
mkdir -p .local/definitions
dexcli visualize budget_round.py --python .venv/bin/python --json --lint app \
  --out .local/definitions/BudgetRevisionRound
```
