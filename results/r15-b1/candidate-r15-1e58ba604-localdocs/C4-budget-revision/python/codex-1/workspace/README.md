# Regional budget revision

One Dex run handles one quarterly round. Department approval Steps run concurrently. Each pass publishes the adjustment to a durable queue. One consumer takes the next approved adjustment and follows the open, compute, and save Steps without taking another item. A recovery Step records a failure and returns the consumer to the queue. An obsolete compute records a withdrawal and returns directly to the queue. The final Step waits for one terminal outcome per department and commits the report.

The spreadsheet service owns sheet versions and draft state. Dex owns department progress and the round report. The controller starts the round and reads Dex state. The department services make all approval decisions automatically.

## Run it

Install the pinned packages with Python 3.11 or later and connect the worker
and controller to the same Dex Server. The SDK used here is
`dex-python-sdk==1.45.17`. Set `DEX_SERVER_ADDRESS` to the server's gRPC
address if it differs from `127.0.0.1:8801`. The worker reads
`DEX_TEST_SERVICES_URL` from its environment.

```sh
python3 -m venv .venv
.venv/bin/python -m pip install -r requirements.txt
.venv/bin/python controller.py worker
```

In another shell, give the controller a JSON file with one adjustment per
department. Amounts can be positive, zero, or negative.

```json
[
  {"department": "Marketing", "amount_usd": 1200},
  {"department": "Operations", "amount_usd": -350}
]
```

```sh
.venv/bin/python controller.py start 2026-Q4 adjustments.json
.venv/bin/python controller.py status 2026-Q4
.venv/bin/python controller.py wait 2026-Q4 --timeout 3600 > 2026-Q4-report.json
```

`start` returns the Dex run ID. Repeating the same start input while its run
is the latest returns the same run ID. The application uses a single Flow ID
for the shared spreadsheet, so Dex rejects an overlapping round. The Python
SDK reads the latest run under that ID. Export the report before starting the
next quarter if finance needs to keep it. The supplied Dex development server
retains closed runs for seven days by default.

`status` reports current department progress or the completed report.
`wait` prints the completed report, with departments in input order. Its
deadline is in seconds and can be increased or retried without affecting the
round. Each application interval is in UTC. Its start is when the spreadsheet
consumer takes the adjustment for opening, and its finish is when that
adjustment is recorded as saved, failed, or withdrawn. Both timestamps are
null if approval failed before application began.

The controller assumes department names are unique within a round and accepts
up to 254 departments, leaving two of the development server's 256 worker
slots available for coordination. Each external stage has two total attempts
and an independent timeout sized for the documented service duration. A
compute response that explicitly reports obsolescence ends application
immediately. The spreadsheet service has no documented draft cleanup
endpoint, so the workflow ends its ownership of failed or withdrawn drafts
and takes the next approval. Each request sends a stable idempotency key
across its attempts. The service contract does not say whether the key is
honored or provide an operation lookup, so a lost response after an external
write may leave its result uncertain.

## Verify the source

```sh
dexcli visualize budget_revision.py --json --out .dex/definitions/RegionalBudgetRevision
.venv/bin/python -m py_compile budget_revision.py controller.py
```
