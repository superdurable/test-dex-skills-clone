# Expense claims

Go 1.26, released Dex Go SDK v1.45.16, and dexcli v1.48.0. This is a local demonstration with a fixed payroll function and no UI or real external services. The controller is trusted and does not authenticate actor IDs; a real integration must authenticate and authorize users, including reads, at its boundary.

Run from this directory:

```sh
dexcli visualize expense.go --schema-version 2.0 --json --out .dex/expense
dexcli dev --open=false --connectors-mcp=false --flow-rendering-dir .dex --zd-data-dir .dex/data
# In another terminal:
go run . worker
# In another terminal:
go run . start '{"number":"claim-1","employee":"alice","manager":"bob","financeDirector":"dana","amountCents":60000,"description":"Travel"}'
go run . get claim-1
go run . decide claim-1 '{"actor":"bob","source":"manager","approved":true,"comment":"OK"}'
go run . get claim-1
```

Set `DEX_ADDRESS` to change the default server `127.0.0.1:8801`. Amounts are positive integer cents, avoiding floating-point rounding. Claim numbers must produce a valid Dex Flow ID and must never be reused. The director is supplied as a claim fact; the fixed payroll returns `PAY-EXAMPLE-001`. A start returns before the initial Step commits, so a read immediately after start may not yet contain claim state. For a director action use `"source":"finance_director"` and the director's actor ID. Each `decide` command creates a fresh unique decision ID. It reports acceptance only after the winning decision is committed. If its request times out, the outcome is unknown and the caller must inspect the claim. Two queued decisions can both pass initial validation but only the first consumed decision wins; after the timer wins, manager messages cannot determine the claim.

Payroll receives `expense/<claim number>` on every attempt. The fake always succeeds. A real implementation must honor that reference across ambiguous timeouts, return the original payment number for duplicate references, and preserve its deduplication records throughout recovery. Retries are bounded to one year; if exhausted, the Flow fails with the claim still approved and requires operator recovery. The external call has a 10-second timeout. Dex state remains available after completion until the server's retention policy purges it. Nothing here provisions payroll, authentication, or long-term retention.

For a local escalation exercise, wait until `get` shows `awaiting_manager`, then skip the real 72-hour Timer:

```sh
dexcli flow skip-timer expense-claim-1 --step-type awaitManager --condition-index 0 --yes
```

Check with `go test ./...` and the visualization command above. See DESIGN.md for the process and consistency model.
