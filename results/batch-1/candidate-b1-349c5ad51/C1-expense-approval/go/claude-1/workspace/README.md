# Expense claims on Dex (Go)

- `claims/flow.go`: `ExpenseClaimFlow`, one run per claim (Flow ID = claim number).
- `claims/fakes.go`: fixed-result payroll stand-in.
- `cmd/controller`: Worker plus HTTP controller.

Run: `dexcli dev -open=false`, then `go run ./cmd/controller` (env `DEX_ADDRESS`, `LISTEN_ADDRESS`).

    POST /claims                    {"claimNumber","employee","manager","amountUsd","description"}
    POST /claims/{n}/decision       {"role":"manager|finance_director","actor","approved","comment"}
    GET  /claims/{n}                state, who must decide, payment number

Check graph: `dexcli visualize claims/flow.go -json -out - -lint app`.
