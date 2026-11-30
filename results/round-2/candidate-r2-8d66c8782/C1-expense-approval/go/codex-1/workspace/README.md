# Expense claims

A Go Dex Flow and a small command-line controller. One `ExpenseClaimFlow` owns each claim; the stable Flow ID is `claim-<number>`, and a hash of the complete claim is its start request ID. Repeating the same start is safe; reusing a claim number for different facts conflicts. Amounts are integer US cents.

The initialization Step records either `approved` or `awaiting_manager`. The manager wait races a 72-hour durable timer and a decision signal. Escalation and the decision RPC lock the same state Attribute, so only one can commit first. The RPC atomically checks the current role and actor, records the decision and signals the relevant waiting Step. A second caller receives `accepted: false`; the controller retries transient lock conflicts. The director wait has no timer. The record retains the role, decision and optional comment. Payroll executes in a separate Step, with a ten-second call timeout and the Flow ID as the stable idempotency reference. It retries while heartbeating, and an exhausted execution returns to payment. Once the service returns a payment number, the Flow records `paid` and completes. Repeated calls must be deduplicated by the payroll service using that reference, including after a timeout or Worker failure.

`FixedPayroll` is an intentionally fixed replacement, not a real payroll integration or a simulation of a durable payment ledger. Real payroll must honor the reference for the full lifetime of a claim and return the original payment number for repeated calls. A timeout or lost RPC response can also leave the caller unsure whether its decision was accepted; read the durable claim state to reconcile it. State reads can report `initializing` briefly after start.

The controller is a local, trusted demonstration: it accepts actor and role values from its caller and does not authenticate them. A real system must authenticate callers and bind these values to the authenticated identity, restrict who may start claims and view them, and protect direct Dex access. Do not expose this controller as an authorization boundary. The director is supplied as a claim fact in this demo; a production boundary must obtain it from trusted configuration. The Flow retains state in Dex after completion according to the server's retention configuration.

## Run

Requires Go 1.26.5 and a compatible Dex Server and `dexcli`. The SDK is pinned in `go.mod`. For a local server:

```sh
dexcli visualize claims/flow.go --schema-version 2.0 --json --out definitions/expense-claim
dexcli dev --open=false --flow-rendering-dir definitions
```

In a second terminal, use the server address printed by `dexcli dev`:

```sh
go run ./cmd/controller -server 127.0.0.1:8801 -cache .worker-cache worker
```

In another terminal:

```sh
go run ./cmd/controller -server 127.0.0.1:8801 start '{"number":"1001","employee":"alice","manager":"maria","director":"dana","amountCents":75000,"description":"Travel"}'
go run ./cmd/controller -server 127.0.0.1:8801 state 1001
go run ./cmd/controller -server 127.0.0.1:8801 decide '{"number":"1001","actor":"maria","role":"manager","approved":true,"comment":"Approved"}'
go run ./cmd/controller -server 127.0.0.1:8801 state 1001
```

For an escalated claim use role `finance_director` and the director's actor ID. Set `approved` to `false` to reject. Run the Worker continuously; each controller command is a separate client. Wait for initialization before submitting a decision. A rejected or paid claim is terminal.

Source checks: `go test ./...`, `go build ./...`, and the visualization command above. The graph is emitted in `definitions/expense-claim.json`.
