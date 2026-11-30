# Expense claims with Dex

One `ExpenseClaimFlow` owns each claim. Amounts are positive integer US cents; $500 is 50000 cents. Claim numbers are globally unique and are the Dex Flow IDs. The employee, manager and finance director are stable identity strings supplied at submission. The controller is a trusted local boundary: a production caller must authenticate the user and derive actor identity and role from trusted records. The finance director is provided per claim because no directory was specified. The description is required.

`AssessClaim` records the initial status and automatically approves amounts up to 50000 cents. Larger claims wait on the manager's channel and a three-day durable timer. The manager decision RPC and escalation step lock the same state: one commits first. Once escalation commits, only the named finance director can decide. The RPC atomically records the winner and signals its waiting step; concurrent or late decisions return `not accepted`. Lock conflicts are retried by the controller. An RPC network failure can leave its result uncertain; read the claim before retrying. A claim may briefly show `initializing` before the first Step commits. Automatic approvals have no human decision; human decisions retain source, actor and optional comment.

`ReimburseClaim` uses `expense-<claim number>` on every payroll attempt, including after a timeout or worker restart. It calls a fixed-result async function in `claim_flow.py`; it does not contact a payroll service. A real replacement must enforce reference-based idempotency, return the original payment number on repeat calls, and classify its transient errors for the retry loop. Calls have a 10-second limit, with heartbeats and 30-second retry intervals. Dex retries failed attempts for up to 365 days; persistent failures beyond this need operator recovery. Exactly-once payment depends on the real payroll service honoring its reference contract; the fixed substitute does not simulate an outage or persist payments. The paid state is committed only after a payment number is returned.

## Run locally

Python 3.11 or later and compatible `dexcli` are required. Install the pinned released SDK:

```sh
python3 -m venv .venv
.venv/bin/pip install -r requirements.txt
PATH="$PWD/.venv/bin:$PATH" dexcli visualize claim_flow.py --schema-version 2.0 --json --out definitions/expense-claim
dexcli dev --open=false --connectors-mcp=false --flow-rendering-dir definitions --zd-data-dir .dex-data
```

Use the server address printed by `dexcli dev` in separate terminals:

```sh
.venv/bin/python controller.py --server 127.0.0.1:8801 worker
.venv/bin/python controller.py --server 127.0.0.1:8801 start --claim-number C-1 --employee alice --manager bob --finance-director carol --amount-cents 75000 --description Travel --request-id C-1
.venv/bin/python controller.py --server 127.0.0.1:8801 read C-1
.venv/bin/python controller.py --server 127.0.0.1:8801 decide C-1 --actor bob --source manager --decision approve --comment 'Approved'
```

Use `--decision reject` for rejection and `--source finance_director --actor carol` after escalation. Start retries of the same request must reuse the same request ID and identical claim payload; a different request for an existing claim number is rejected. Retained Dex state supplies reads after completion. For a local escalation demonstration, after the manager wait is active, run `dexcli flow skip-timer C-1 --server 127.0.0.1:8801 --step-type AwaitManager --condition-index 0 --yes`; the business duration remains three days.

The controller is a minimal CLI and Python class. No connector is needed for the explicitly requested fixed-result internal payroll substitute. Retain Dex server data and do not reuse claim numbers, including after completion, so payroll references remain unique.
