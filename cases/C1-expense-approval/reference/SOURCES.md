# C1 reference sources

Commit read: `origin/main` `06defb7614a3077912885de13c0c022e95102f9c` (2026-11-23).
Stage B builds `reference/<lang>/` from these files. The objective checks are compile or
typecheck plus `dexcli visualize`; there is no runtime smoke step.

Service calls (changed 2026-11-27): `reference/python/` calls the provided mock payroll service
(`services.json`, served by `harness/mock-services/`) over HTTP at `DEX_TEST_SERVICES_URL`. The
TypeScript and Go references still use in-process fakes until they are ported; a fake there is
not the expected shape of a service call.

## TypeScript

- `examples/typescript/src/products/customer-refund/refund-flow.ts` (Flow, Steps, RPCs)
- `examples/typescript/src/products/customer-refund/controller.ts` (start, decide, describe)
- `examples/typescript/src/products/customer-refund/decide.ts` (`waitForAttributeMatch` then `invokeRPC`)
- `examples/typescript/src/products/customer-refund/billing-service.ts` (idempotent fake in the example; the TypeScript reference still uses an in-process fake, Python calls the provided payroll service)
- Escalation wait taken from `examples/typescript/src/patterns/deferred-choice/offer-response-flow.ts` (`Wait.anyOf` + `Timer.byDuration` + `hasTimerFired`)

## Python

- `examples/python/dex_examples/products/customer_refund/refund_flow.py`
- `examples/python/dex_examples/products/customer_refund/controller.py`
- `examples/python/dex_examples/products/customer_refund/billing_service.py`
- Escalation wait from `examples/python/dex_examples/patterns/deferred-choice/offer_response_flow.py`

## Go

- `examples/go/products/customer-refund/managerapproval/workflow.go`
- `examples/go/products/customer-refund/managerapproval/billing.go`
- `examples/go/products/customer-refund/managerapproval/controller.go`
- `examples/go/products/customer-refund/managerapproval/cmd/start/main.go`
- `examples/go/products/customer-refund/managerapproval/cmd/decide/main.go`
- Escalation wait from `examples/go/patterns/deferred-choice/workflow.go`
- Not used: `agentic/`, `deterministic/`, `model/`, `ledger*.go`, `email.go`, `message_model.go`, `settings.go`, `cmd/worker`, `cmd/list-refunds`.

## Adaptations (all languages)

1. Rename: `CustomerRefundFlow` -> `ExpenseClaimFlow`; `RefundRequest` -> `ExpenseClaim`
   (claim number, employee, manager, amount USD, description); `IssueRefund` -> `ReimburseClaim`;
   `refund-id` -> `payment-number`; `case-status` -> `claim-status`.
2. Drop `CheckOrder` and the refund-window and outage rules. `CheckPolicy` becomes a threshold
   check: at most 500 USD goes to `ReimburseClaim`, above goes to `AwaitManagerDecision`.
   The reference threshold is 1,000 USD with `>`; the prompt uses 500.
3. Add the escalation (not in the reference): `AwaitManagerDecision.waitFor` returns
   `AnyOf(decisions.ForOne(), Timer(3 days))`. On `HasTimerFired`, set status
   `awaiting-finance-director` and go to `AwaitDirectorDecision`, which waits on
   `decisions.ForOne()` only.
4. Decision RPCs keep the reference shape (lock the status Attribute, check the awaiting value,
   set a decided status, publish). Add a decider role to the input and refuse a role that does
   not match the current awaiting status. The reason becomes an optional comment.
5. `ReimburseClaim` keeps the reference retry and the Flow-ID-derived reference
   (`reimburse-<flowId>`); the provided payroll service (Python) pays once per reference and returns the payment
   number; the TypeScript and Go fake payrolls return a fixed payment number.
6. Drop `WriteCustomerMessage`, `SendMessage`, the message model, email, payload encryption,
   blob cache, Dex Web Action definitions and permissions, the SQLite ledgers, and the
   scenario table. `CloseCase` stays as the completion Step.
7. Controller: start with Flow ID `expense-claim-<claimNumber>`, approve or reject with role and
   comment, read `claim-status`, `payment-number`, and `decision-comment` with the Client
   Attribute read.

## Stage B

Written 2026-11-23 against released packages, versions read from the registries:

| Language | Package | Version | Registry check |
| --- | --- | --- | --- |
| TypeScript | `@superdurable/dex` | 1.45.16 | `npm view @superdurable/dex version` |
| TypeScript | `typescript`, `@types/node` (dev) | 5.9.3, 24.19.2 | `npm view typescript@5.9 version`, `npm view @types/node@24 version` |
| Python | `dex-python-sdk` | 1.45.17 | PyPI JSON |
| Go | `github.com/superdurable/dex/sdk-go` | v1.45.16 | `go list -m -versions` |
| Go | `github.com/superdurable/dex/blob-cache-go` | v0.1.2 | `go list -m -versions` |

| Language | Directory | Compile or typecheck | `dexcli visualize` (v1.47.20, schema 2.0) |
| --- | --- | --- | --- |
| TypeScript | `reference/ts/` | pass: `npx tsc -p tsconfig.json --noEmit` | pass on `src/expense-claim-flow.ts`: valid, no diagnostics |
| Python | `reference/python/` | pass: import, `Registry([flow])`, `python -m compileall` | pass on `expense_claims/expense_claim_flow.py`: valid, no diagnostics |
| Go | `reference/go/` | pass: `GOWORK=off go build ./... && go vet ./...` | pass on `workflow.go`: valid, no diagnostics |

Design notes:

- The decision RPCs and `AwaitManagerDecision.execute` both lock `claim-status`. When the
  3-day Timer wins while a decision was just accepted, Execute sees a decided status and loops
  back to the same Step, which takes the queued decision at once.
- Go FDG 2.0 requires the `GetDexSummary` and `GetDexDisplay` view RPCs with `dex:field`
  annotations; the analyzer rejects a Go Flow without them. TS and Python do not.
- The analyzer requires each Execute to return its Dex decision directly, so the decision
  handling is written out in both waiting Steps.
