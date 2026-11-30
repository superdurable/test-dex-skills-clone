# Expense claims

Each claim number identifies one Dex Flow. Dex stores the claim, its assigned approvers, the current state, the accepted decision and comment, and the payment number. The employee, their named manager, and the configured finance director can read the claim.

- Submission records a manager deadline 72 hours from submission for claims over USD 500. The decision RPC and the escalation Step use the same lock. The RPC checks the deadline before admitting a decision, saves the winning outcome, and wakes the Flow in the same commit.
- Approved claims use the provided payroll HTTP service. Every attempt for a claim uses the same reference. Dex retries transient errors and resumes after a durable cooldown if the retry window runs out. The claim remains approved until the payment number is saved.
- Paid and rejected claims stay available in Dex as idle Flows so closed-run retention does not remove their state or permit reuse of a claim number.

## Run

Use Python 3.11 or later and a compatible Dex Server. Install the pinned, released SDK into a virtual environment.

```bash
python3 -m venv .venv
.venv/bin/python -m pip install -r requirements.txt
```

Set `DEX_ADDRESS` to the Dex gRPC address (defaults to `127.0.0.1:8801`). The Worker reads `DEX_TEST_SERVICES_URL` from the environment. Set `EXPENSE_FINANCE_DIRECTOR` to the director's actor ID when submitting claims. Start the Worker in its own terminal and wait for its readiness message.

For a local Dex Server, run `dexcli dev` in a separate terminal with free ports and its own data directory. For example, if ports 18801 and 18802 are free:

```bash
dexcli dev --dex-port 18801 --web-port 18802 --zd-data-dir .local/dex-dev \
  --open=false --connectors-mcp=false
```

Set `DEX_ADDRESS=127.0.0.1:18801` in both the Worker and controller terminals for that example.

```bash
.venv/bin/python controller.py worker
```

Run the controller commands from another terminal with the same Dex address.

```bash
export EXPENSE_FINANCE_DIRECTOR=director-7
.venv/bin/python controller.py submit EXP-1001 \
  --employee employee-42 --manager manager-9 --amount-usd 525.50 \
  --description 'Conference travel'
.venv/bin/python controller.py status EXP-1001 --actor employee-42
.venv/bin/python controller.py approve EXP-1001 --actor manager-9 --role manager \
  --comment 'Travel policy verified'
.venv/bin/python controller.py status EXP-1001 --actor employee-42
```

Use `reject` with the same options to reject a pending claim. After escalation, use `--actor director-7 --role finance_director` for either action. An unaccepted decision returns JSON with `accepted: false` and a reason, and exits with code 1. To replay a decision after an ambiguous transport failure, repeat the command with the same options and `--request-id`. The controller returns that ID with the result or Dex error. Repeating an identical submission returns the existing run. Submitting different details under the same claim number returns a conflict.

## Assumptions

- The controller runs in a trusted environment. The caller supplies verified employee, manager, and actor IDs. The director assignment is captured at submission.
- Claim numbers are unique across the organization. Amounts are positive USD values in whole cents.
- The manager has 72 elapsed hours from submission. A decision qualifies if it has the correct role and actor when evaluated under the Dex lock. After the deadline the read path immediately shows the finance director as the assignee, even if a Worker has yet to process the escalation timer.
- A permanent payroll request error fails the Dex run for operator inspection. The supplied service's timeout and unavailable responses are retryable.

## Source checks

```bash
.venv/bin/python -m py_compile expense_claim.py controller.py
mkdir -p .local
dexcli visualize expense_claim.py --json --out .local/expense-claim --python .venv/bin/python
```
