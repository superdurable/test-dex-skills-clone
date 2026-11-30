# Expense claims

A Go process using Dex SDK v1.45.16. The included controller and payroll are local demonstrations; they do not call a real payroll service. Amounts are integer US cents. The fixed director identity is `finance-director`.

## Run

Requires Go and a compatible Dex Server. With dexcli v1.47.20:

```sh
dexcli visualize claim.go --schema-version 2.0 --json --out definitions/claim
dexcli dev --open=false --connectors-mcp=false --flow-rendering-dir definitions --zd-data-dir /tmp/expense-dex-data
# In another terminal, use the server address printed by dexcli:
go run . 127.0.0.1:8803 serve
```

Keep the worker running, including during the three-day wait and payroll recovery. In other terminals:

```sh
go run . 127.0.0.1:8803 start '{"number":"EXP-1","employee":"alice","manager":"mary","amount_cents":75000,"description":"Travel"}'
go run . 127.0.0.1:8803 get EXP-1
go run . 127.0.0.1:8803 decide EXP-1 '{"actor":"mary","role":"manager","approve":true,"comment":"OK"}'
# After escalation use actor "finance-director" and role "finance_director".
```

Each command also starts a short-lived worker. `serve` provides the continuous worker. `start` returns a stable flow ID after acceptance, and `get` reads the durable state, including after closure. `decide` returns `accepted: false` for a decision that lost or is no longer eligible. Transport errors and timeouts do not prove whether a decision was accepted; read the claim to reconcile. Identity strings in this demo are caller-supplied, not authenticated. A real integration must authenticate callers and bind the actor to the authenticated identity before exposing the controller.

## Design

Each claim number owns one Flow ID, with reuse forbidden. A hash of the full start payload is the request ID, so retrying the same submission is idempotent while a different payload for the same number conflicts. Initial durable state makes the claim readable immediately. One state Attribute holds the claim, status, decision and payment number. `BeginClaim` routes amounts up to 50000 cents to payment; larger claims wait for the manager. A durable timer is anchored to Flow start; escalation and the decision RPC share the state lock. The RPC checks assignment under that lock, records the winning decision and schedules payment or closure atomically. After escalation only the director can decide. The director wait has no timeout. The lock also protects the initial routing against an immediate decision. Lock conflicts are retried with a bounded caller deadline.

The payment Step calls the injected payroll function with the stable Flow ID as reference and a 20-second call timeout. Retry backoff is capped at one minute, with a year-long retry budget and a recovery Step that begins another budget. A timeout may have paid; repeating the same reference depends on payroll's stated idempotency contract and must return the original payment number. State remains approved until the payment number is recorded. Exactly-once payment depends on that external contract and on preserving claim identity; the included fixed function models its deterministic response but does not simulate a real payment ledger or outages. Retained Dex state is the source of reads; retention and purge are deployment policies.

No external Connector is needed for the explicitly requested fixed service. Replace `FixedPayroll` through the injected `Payroll` interface only when integrating a real service. This demo has no UI, identity provider, permissions infrastructure, or real provider credentials.

## Checks

```sh
gofmt -w claim.go main.go
go vet ./...
go build ./...
dexcli visualize claim.go --schema-version 2.0 --json --out definitions/claim
```
