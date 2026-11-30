# Expense reimbursement

Each claim number owns one Dex Flow. The submitted claim and its current state are stored together in a Dex Attribute, readable directly from Dex even when the worker is offline.

Amounts through $500 enter the approved state and go to payroll. Larger amounts start in the manager's queue. A durable timer moves them to the finance director after 72 hours from submission. The decision RPC checks that same cutoff and takes the same state lock as the timer handler, so a delayed timer cannot extend the manager's authority. The RPC records one winning decision with its role, actor and optional comment. Approval and scheduling payroll commit together. A competing caller receives a result that says whether its decision was accepted.

Payroll runs in a separate Step without the decision lock. Every attempt sends the same reference derived from the claim number. A charge with an uncertain response or a service outage is retried by Dex. If a retry window is exhausted, a durable timer schedules a fresh window. The claim stays approved until payroll returns a payment number and Dex commits the paid state.

## Assumptions

- Claim numbers are unique within this payroll system. Repeating the same submission returns the original run. A different submission with the same number is a conflict.
- Amounts must be positive USD amounts with at most two decimal places and fit within 16 whole-dollar digits.
- The CLI is a trusted internal controller. It takes actor identities from its caller and checks them against the employee, the assigned manager and the configured finance director. A host application supplying those identities is responsible for authenticating them.
- Each claim captures the configured finance director when submitted. Finalized claims remain as idle Dex entities so state and claim numbers remain available while the Dex data is retained.

## Run

Use Python 3.11 or later and a running Dex server. The worker reads the supplied payroll base URL from `DEX_TEST_SERVICES_URL`.

```sh
python3 -m venv .venv
.venv/bin/python -m pip install -r requirements.txt

export DEX_SERVER_ADDRESS=127.0.0.1:8801
export EXPENSE_FINANCE_DIRECTOR=director
.venv/bin/python controller.py worker &
WORKER_PID=$!
printf 'Expense worker PID %s\n' "$WORKER_PID"
```

Use the address of your Dex server and wait for the worker to print its ready message. Submit a claim, read it as the employee, and decide it as the assigned approver.

```sh
.venv/bin/python controller.py submit EXP-001 \
  --employee employee --manager manager --amount-usd 625.40 --description "Client visit"

.venv/bin/python controller.py status EXP-001 --actor employee

.venv/bin/python controller.py decide EXP-001 --actor manager --role manager \
  --outcome approved --comment "Receipts checked" --request-id exp-001-approval
```

Use `--outcome rejected` to reject a claim. After escalation, use `--actor director --role finance_director`. The decision command returns JSON and exits with code 0 for an accepted decision or 2 for a decision that did not count. Exit code 1 indicates an error. If Dex could not confirm an action, retry with identical inputs and the same decision request ID printed by the controller. An accepted approval may show as `approved` until payroll confirms it. The status command reports `paid` and the payment number together and returns `amount_usd` as a decimal string. If payroll rejects the request with a permanent client error, the state stays `approved` and exposes `payroll_error`.

Stop the worker you started with `kill "$WORKER_PID"`.

## Validate the source

```sh
mkdir -p .verify/fdg
.venv/bin/python -m compileall -q expense_flow.py controller.py
dexcli visualize expense_flow.py --language python --python .venv/bin/python \
  --json --out .verify/fdg/ExpenseClaimFlow
```
