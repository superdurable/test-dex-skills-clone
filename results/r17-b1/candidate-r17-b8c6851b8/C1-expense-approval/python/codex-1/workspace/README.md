# Expense claims

One Dex Flow owns each globally unique claim number. Submission stores the claim, its assigned approvers, and its starting status in Dex. Claims up to and including $500 enter payroll immediately. Larger claims wait for a decision or a durable three-day manager timer. After escalation, the finance director can decide without a deadline.

The decision RPC serializes approver eligibility and the terminal decision with a Dex Attribute lock. It records the winning decision and wakes the Flow in the same commit. Reads use committed Dex Attributes and apply the same UTC cutoff rule while a timer is waiting for a Worker. Payroll runs in a separate, unlocked Step. Every attempt sends the same reference for the claim number. The Flow records the payroll number only after payroll confirms it. Dex retries with backoff and schedules a durable cooldown before starting another retry cycle if payroll is still unavailable.

## Assumptions

Claim numbers are globally unique and never reassigned. USD amounts are positive and supplied to the cent. The manager window is 72 hours from submission in UTC. Admission time is checked by the decision Worker under the lock, and the first eligible decision committed by Dex wins. The controller is a trusted integration boundary. Its caller supplies identities verified by the surrounding system, and it checks that decision and read callers are assigned to the claim. The configured finance director is captured when the claim is submitted.

Terminal claims retain their Dex Attributes in an idle Flow with no active Steps. This keeps paid and rejected claims readable, and keeps their claim numbers reserved, without relying on Dex's closed-run retention window. Keep the Dex state directory or backing store to retain these records.

## Install and run

Use Python 3.11 or newer. Install the application and its dependencies with `python -m pip install .`.

Point `DEX_SERVER_ADDRESS` at your Dex Server. It defaults to `127.0.0.1:8801`. For local development, run `dexcli dev` on free ports with a dedicated `--zd-data-dir`. Export `DEX_TEST_SERVICES_URL` with the base URL from the task environment before starting the Worker. Set `DEX_FINANCE_DIRECTOR` in the submission environment to your director's identity. The default identity is `finance-director`.

```sh
expense-claims worker
```

Use another terminal with the same Dex Server address for controller commands.

```sh
expense-claims submit EXP-1042 --employee jordan --manager lee \
  --amount-usd 728.29 --description "Conference hotel"
expense-claims status EXP-1042 --actor jordan
expense-claims decide EXP-1042 --role manager --actor lee --outcome approve \
  --comment "Receipts reviewed" --request-id EXP-1042-manager-1
expense-claims status EXP-1042 --actor lee
```

Pass `--outcome reject` to reject. After escalation, use `--role finance_director` and the assigned director's identity for either outcome. The optional comment is recorded with the winning decision. Decisions return JSON with `accepted` and `reason`. An unaccepted decision exits with status 2. If a decision reply is lost, repeat the command with the same request ID and inputs. Repeating an identical submission returns its original run ID. Submitting different details for the same claim number returns a conflict.

`status` reads Dex without a running Worker. It returns the required approver while a claim is pending and the payroll payment number once paid.

## Source checks

```sh
python -m compileall -q expense_claims
dexcli visualize expense_claims/workflow.py --language python --json --out -
```

Verified with Dex CLI 1.48.1 and the released Dex Python SDK 1.45.18.
