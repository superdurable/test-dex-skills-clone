# Expense claims

One Dex Flow owns each claim. The start commits the claim and its initial review together. Amounts through USD 500.00 start approved. For larger amounts a durable Timer moves the claim from the manager to the finance director. The review RPC and the Timer's Execute share a Dex Attribute lock. The RPC checks the submitting actor, role, current review, and deadline under that lock. It commits the decision and schedules reimbursement or closes the rejected claim.

The reimbursement Step calls payroll with the Flow ID as the payment reference. Failures schedule a durable 30-second retry with the same reference. The claim stays approved until the Step commits the returned payment number, at which point it is paid. The controller reads the claim, review, and payment number from one committed Dex snapshot.

## Run

Requires Go 1.24 or newer and a reachable Dex server. Build and start the controller and its pull Worker in one process.

```sh
go build -o expenseclaims ./cmd/expenseclaims
export DEX_ADDR=127.0.0.1:8801
export CLAIMS_ADDR=127.0.0.1:8080
export FINANCE_DIRECTOR_ID=director
# DEX_TEST_SERVICES_URL must be set to the provided service base URL.
./expenseclaims
```

`DEX_ADDR` and `CLAIMS_ADDR` default to the addresses above. Set `DEX_CACHE_DIR` to override the default local SDK cache directory `.dex-cache`. Claim state lives in Dex. To run a private local Dex stack, use free ports and a separate state directory. For example, if 8811 and 8812 are free, run `dexcli dev --dex-port 8811 --web-port 8812 --zd-data-dir .runtime/local-dex --connectors-mcp=false --open=false` and set `DEX_ADDR=127.0.0.1:8811` for the controller.

## Controller API

The controller expects a trusted caller or gateway to supply the authenticated identity in `X-Actor-ID`. Submission supplies the employee and their manager's IDs. The controller checks that the caller is the employee and uses the supplied manager assignment. The configured finance director is captured on each claim when it is submitted. Submitting the same number and details again acknowledges the original claim. Using the same number with different details returns HTTP 409.

Set `CLAIMS_URL` to match the controller's listener address. To submit a claim, send the amount as a JSON number in dollars with up to two decimal places.

```sh
CLAIMS_URL=http://127.0.0.1:8080
curl -sS "$CLAIMS_URL/claims" \
  -H 'X-Actor-ID: employee-42' -H 'Content-Type: application/json' \
  -d '{"claim_number":"EXP-101","employee":"employee-42","manager":"manager-7","amount_usd":640.25,"description":"Client visit train fare"}'
```

Use `GET /claims/{number}` as the employee, assigned manager, or finance director. The response includes the assigned reviewer while pending, any accepted human decision with its role and comment, and the payroll payment number when paid.

```sh
curl -sS "$CLAIMS_URL/claims/EXP-101" -H 'X-Actor-ID: employee-42'
```

Submit a decision with `POST /claims/{number}/decision`. Use `manager` or `finance_director` for `role`, and `approve` or `reject` for `decision`. The comment is optional. The manager has 72 elapsed hours from submission to decide. The director can decide after that window and has no deadline. The first eligible decision to commit wins. HTTP 200 with `accepted: true` confirms it. HTTP 409 with `accepted: false` and a reason means the action was refused. On a transport failure or HTTP 503, replay the same decision with the same caller-chosen `Idempotency-Key` to recover its response while Dex retains the request.

```sh
curl -sS "$CLAIMS_URL/claims/EXP-101/decision" \
  -H 'X-Actor-ID: manager-7' -H 'Content-Type: application/json' \
  -H 'Idempotency-Key: EXP-101-manager-decision-1' \
  -d '{"role":"manager","decision":"approve","comment":"Receipts verified"}'
```

Claim numbers are unique and case-sensitive. Use up to 80 URL-safe characters from letters, digits, dots, underscores, and hyphens, starting with a letter or digit. Expenses must be positive. Dex serves retained claims after they are paid or rejected, including during Worker outages.

## Checks

```sh
go test ./...
go vet ./...
mkdir -p .runtime
go build -o .runtime/expenseclaims ./cmd/expenseclaims
dexcli visualize claims/workflow.go --lint app --json --out .runtime/expense-claim
jq -e '.valid' .runtime/expense-claim.json
```
