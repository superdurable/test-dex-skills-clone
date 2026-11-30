# C5 reference sources

Commit read: `origin/main` `06defb7614a3077912885de13c0c022e95102f9c` (2026-11-23).
No runtime smoke step is planned. The pattern directories have no controller; client calls
come from the integration tests listed below.

Service calls (changed 2026-11-27): `reference/python/` calls the provided mock fulfilment
service (`services.json`, served by `harness/mock-services/`) over HTTP at
`DEX_TEST_SERVICES_URL`. The TypeScript and Java references still use in-process fakes until
they are ported; a fake there is not the expected shape of a service call.

## TypeScript

- `examples/typescript/src/patterns/deferred-choice/offer-response-flow.ts`
- Client usage: `examples/typescript/test/integ/control-structure-patterns.test.ts`

## Python

- `examples/python/dex_examples/patterns/deferred-choice/offer_response_flow.py`
- Client usage: `examples/python/tests/integ/test_control_structure_patterns.py`

## Java

- `examples/java/src/main/java/io/superdurable/dex/patterns/deferredchoice/OfferResponseFlow.java`
- Client usage: `examples/java/src/test/java/io/superdurable/dex/integ/ControlStructurePatternsIntegTest.java`
- Not used: `patterns/workflowpatterns/DeferredChoiceFlow.java` (a separate workflow-patterns variant).

## Adaptations (all languages)

1. Rename: `OfferResponseFlow` -> `PurchaseOrderConfirmationFlow`; `AwaitOfferResponse` ->
   `AwaitSupplierAnswer`; `FulfillOffer` -> `HandToFulfilment`; `CloseRejectedOffer` ->
   `CloseDeclinedOrder`; `ExpireOffer` -> `CancelUnansweredOrder`; Channels
   `supplierConfirmed` (declared first) and `supplierDeclined`; RPCs `confirmPurchaseOrder`,
   `declinePurchaseOrder`.
2. Timer 3 days -> 48 hours. Input: purchase order number (string), as in the example.
3. Add (not in the example): a `buyerCancelled` Channel and a `cancelPurchaseOrder` RPC; its
   `ForOne` Condition is the third Channel Condition of the same `AnyOf`, and it leads to
   `CancelUnansweredOrder` like the Timer.
4. `HandToFulfilment` calls the fulfilment service. The provided service (Python) takes only
   the purchase order number and no caller reference; the TypeScript and Java fakes still pass
   the reference `fulfil-<flowId>`.
5. Completion outputs: `confirmed`, `declined`, `cancelled`.
6. Controller: start, confirm, decline, cancel, and wait for the output, adapted from the
   integration test calls.

## Stage B

Written 2026-11-23 against released packages, versions read from the registries:

| Language | Package | Version | Registry check |
| --- | --- | --- | --- |
| TypeScript | `@superdurable/dex` | 1.45.16 | `npm view @superdurable/dex version` |
| TypeScript | `typescript` (dev) | 5.9.3 | `npm view typescript@5.9 version` |
| TypeScript | `@types/node` (dev) | 24.19.2 | `npm view @types/node@24 version` |
| Python | `dex-python-sdk` | 1.45.17 | PyPI JSON `pypi.org/pypi/dex-python-sdk/json` |
| Java | `io.superdurable:dex-sdk` | 1.45.2 | Maven Central `maven-metadata.xml` (classes target Java 8; the pom uses `maven.compiler.release` 17) |

| Language | Directory | Compile or typecheck | `dexcli visualize` (v1.47.20) |
| --- | --- | --- | --- |
| TypeScript | `reference/ts/` | pass: `npm install`, `npx tsc -p tsconfig.json --noEmit` | pass: `dexcli visualize src/purchase-order-confirmation-flow.ts --schema-version 2.0 --json --open=false --out <tmp>/x`; `valid: true`, no diagnostics |
| Python | `reference/python/` | pass: `uv venv .venv`, `uv pip install dex-python-sdk==1.45.17`, import of `purchase_orders.purchase_order_confirmation_flow` and `purchase_orders.controller`, `Registry([flow])` built, `python -m compileall -q purchase_orders` | pass: `dexcli visualize purchase_orders/purchase_order_confirmation_flow.py --python .venv/bin/python --schema-version 2.0 --json --open=false --out <tmp>/x`; `valid: true`, no diagnostics |
| Java | `reference/java/` | pass: `mvn -q compile`; a throwaway probe also built the `Registry` offline | visualize pending dexcli release |

Notes:

- The Java Client invokes RPCs through `client.newRpcStub(PurchaseOrderConfirmationFlow.class, flowId)` and a method reference, as the Java integration test does; no Flow ID argument on `invokeRPC`.
- The outcome is the run's completion output, read with `waitForFlow` plus `singleOutput` / `single_output` / `getSingleOutput`. No status Attribute was added.
