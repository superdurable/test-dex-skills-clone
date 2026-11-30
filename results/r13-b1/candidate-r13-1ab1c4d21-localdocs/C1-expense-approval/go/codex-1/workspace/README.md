# Expense claims

## Run locally

Build the controller with Go 1.24 or later. It uses released Dex Go SDK v1.45.16 and runs a pull Worker alongside the HTTP controller.

```sh
go build -o expense-controller ./cmd/expense-controller
DEX_ADDRESS=127.0.0.1:8801 EXPENSE_HTTP_ADDR=127.0.0.1:8080 ./expense-controller
```

Set `DEX_TEST_SERVICES_URL` to the provided payroll service base URL before starting. Point `DEX_ADDRESS` at a running Dex server. `EXPENSE_FINANCE_DIRECTOR` defaults to `finance-director`, and `EXPENSE_CACHE_DIR` defaults to `.expense-cache`. The cache is local to the controller. Claim state lives in Dex.

The controller is a trusted local integration. It checks `X-Actor` against the identities on each claim. For deployment, an authenticated gateway or trusted caller must supply that identity and verify the employee-to-manager assignment at submission. The configured finance director is captured for each claim at submission.

## Controller API

Submit as the employee. Claim numbers are unique. Repeating the same submission returns HTTP 202, while reusing the claim number with changed details returns HTTP 409.

```sh
curl -sS http://127.0.0.1:8080/claims \
  -H 'X-Actor: alice' -H 'Content-Type: application/json' \
  -d '{"claim_number":"EXP-100","employee":"alice","manager":"bob","amount_usd":735.25,"description":"Conference travel"}'
```

Read the claim as the employee, assigned manager, or assigned finance director. The status is `awaiting_manager`, `awaiting_finance_director`, `approved`, `rejected`, or `paid`. The role in a pending status identifies which of the named participants must decide. The response includes the accepted human decision when present and `payment_number` when paid.

```sh
curl -sS http://127.0.0.1:8080/claims/EXP-100 -H 'X-Actor: alice'
```

Submit a decision with role `manager` or `finance_director`, outcome `approve` or `reject`, and an optional comment. Use the assigned identity for that role. An accepted decision returns HTTP 200 and `accepted: true`. An ineligible or losing decision returns HTTP 409 and `accepted: false`. An unassigned actor receives HTTP 403. Supply a distinct `Idempotency-Key` for each logical decision and reuse it with the same payload if the reply is lost.

```sh
curl -sS http://127.0.0.1:8080/claims/EXP-100/decisions \
  -H 'X-Actor: bob' -H 'Content-Type: application/json' \
  -H 'Idempotency-Key: EXP-100-manager-decision-1' \
  -d '{"role":"manager","outcome":"approve","comment":"Receipt verified"}'
```

## Process model

One Dex Flow owns each claim. Its initial Attribute contains the claim details and participant assignments. Amounts are positive USD decimals with up to two fractional digits and are stored as integer cents. Claims through USD 500 start approved. Other claims start with a manager deadline 72 elapsed hours after submission, in UTC.

The review Step races a durable timer against a decision signal. The decision RPC and escalation Step use the same Attribute lock. The RPC checks the current assignee and deadline under that lock, then commits the decision and wake-up together. The controller read reports the finance assignment after the cutoff even while timer execution is queued. Finance review has no deadline.

The reimbursement Step sends each approved claim to payroll with a stable reference derived from its claim number. Dex retries a failed attempt with backoff and starts a new retry window if the previous window runs out. Each attempt uses the same reference, including after an ambiguous timeout. A separate Step records the payment number in Dex. When the claim is paid or rejected, processing ends and its Flow stays idle so the claim record remains readable and its number stays reserved.

## Source checks

```sh
go test ./...
go vet ./...
dexcli visualize claims/flow.go --lint app --json --out -
```
