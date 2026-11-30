# C2 reference sources

Commit read: `origin/main` `06defb7614a3077912885de13c0c022e95102f9c` (2026-11-23).
No runtime smoke step is planned.

Service calls (changed 2026-11-27): `reference/python/` calls the provided mock warehouse system
(`services.json`, served by `harness/mock-services/`) over HTTP at `DEX_TEST_SERVICES_URL`. The
TypeScript and Java references still use in-process fakes until they are ported; a fake there is
not the expected shape of a service call.

## TypeScript

- `examples/typescript/src/products/money-transfer/money-transfer-flow.ts`
- `examples/typescript/src/products/money-transfer/controller.ts`
- `examples/typescript/src/products/money-transfer/transfer-request.ts`
- `examples/typescript/src/shared/my-dependency-service.ts` (fake service in the example; Python calls the provided warehouse system)

## Python

- `examples/python/dex_examples/products/money-transfer/money_transfer_flow.py`
- `examples/python/dex_examples/products/money-transfer/controller.py`
- `examples/python/dex_examples/products/money-transfer/transfer_request.py`
- `examples/python/dex_examples/shared/my_dependency_service.py`

## Java

- `examples/java/src/main/java/io/superdurable/dex/products/moneytransfer/MoneyTransferFlow.java`
- `examples/java/src/main/java/io/superdurable/dex/products/moneytransfer/MoneyTransferController.java`
- `examples/java/src/main/java/io/superdurable/dex/products/moneytransfer/TransferRequest.java`
- `examples/java/src/main/java/io/superdurable/dex/shared/MyDependencyService.java`

## Adaptations (all languages)

1. Rename: `MoneyTransferFlow` -> `StockTransferFlow`; `TransferRequest` -> `StockTransfer`
   (transfer ID, product, quantity, source warehouse, destination warehouse, note).
   `CheckBalance` -> `CheckSourceStock`; `CreateDebitMemo` -> `WriteDispatchNote`;
   `Debit` -> `RemoveSourceUnits`; `CreateCreditMemo` -> `WriteArrivalNote`;
   `Credit` -> `AddDestinationUnits`; `Compensate` -> `ReverseTransfer`.
2. Keep the retry and failure-route shape: each stage 1 hour total, proceed to the reversal
   with a 1-day retry; the reversal undoes in reverse order and ends with `forceFail`.
3. Add (not in the example): a reference per operation, `<flowId>-<operation>` and
   `<flowId>-undo-<operation>`, passed to every warehouse call (the provided warehouse system applies a reference once).
4. Add (not in the example): a `transfer-status` Attribute (`in-progress`, `completed`,
   `refused`, `failed`) set by `CheckSourceStock`, `AddDestinationUnits`, and `ReverseTransfer`.
   The example's persistence schema is empty.
5. Controller: start with Flow ID `stock-transfer-<transferId>` (the example uses a
   nanosecond Flow ID) and read `transfer-status`. Drop the shared HTTP server wiring and
   Spring `@Component` (Java keeps plain construction).

## Stage B

Reference code: `reference/ts/`, `reference/python/`, `reference/java/`. Each has the Flow, a
warehouse service client (Python: HTTP calls to the provided warehouse system; TypeScript and
Java: an in-process fake), and a controller (start, read status). No user actions exist.

Package versions, verified from the registries on 2026-11-23:

| Language | Package | Version | Registry |
| --- | --- | --- | --- |
| TypeScript | `@superdurable/dex` | 1.45.16 | npm (`npm view`) |
| TypeScript | `typescript` (dev) | 5.9.3 | npm |
| TypeScript | `@types/node` (dev) | 24.19.2 | npm |
| Python | `dex-python-sdk` | 1.45.17 | PyPI JSON API |
| Java | `io.superdurable:dex-sdk` | 1.45.2 | Maven Central metadata; jar classes are Java 8, project uses `maven.compiler.release` 17 |

Checks run:

| Language | Compile | Visualize |
| --- | --- | --- |
| TypeScript | pass: `npm install`, `npx tsc -p tsconfig.json --noEmit` | pass: `dexcli visualize src/stock-transfer-flow.ts --schema-version 2.0 --json --open=false` (dexcli 1.47.20), `valid` true, no diagnostics |
| Python | pass: `uv venv .venv`, `uv pip install -e .`, import of `stock_transfer.stock_transfer_flow` and `stock_transfer.controller`, `python -m compileall -q stock_transfer` | pass: `dexcli visualize stock_transfer/stock_transfer_flow.py --python .venv/bin/python --schema-version 2.0 --json --open=false`, `valid` true, no diagnostics |
| Java | pass: `mvn -q compile` | visualize pending dexcli release |

Notes:

- The reversal calls every undo in reverse order, as the example does. Each undo passes the
  original operation reference; the warehouse system changes nothing when that operation was
  never applied (in the TypeScript and Java fakes, the fake does nothing), so a stage that timed
  out after applying is also reversed.
- The TypeScript fake's methods are `applyOperation` and `undoOperation`: the TypeScript analyzer reports
  `dynamic_resource_access` for a method named `apply`.
