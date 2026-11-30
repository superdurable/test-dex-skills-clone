# Warehouse transfers on Dex (TypeScript)

- `src/transfer-flow.ts` – `WarehouseTransferFlow` (one Flow per transfer; Flow ID = transfer id).
- `src/warehouse.ts` – client for the provided warehouse service (`DEX_TEST_SERVICES_URL`).
- `src/main.ts` – controller + Worker. `POST /transfers` (`source,destination,product,quantity[,note,transferId]`), `GET /transfers/:id`.

Run: `dexcli dev --dex-port 38801 --web-port 38802 --zd-data-dir .run/state --open=false`, then
`DEX_FLOW_SERVICE_ADDRESS=127.0.0.1:38801 PORT=3911 npm start`.

Status (`in_progress|completed|refused|failed`) lives in a Flow Attribute, read with the Client.

Assumptions: stock check runs inside the Flow (retried up to 1h; if the warehouse stays down, marked failed, nothing to reverse).
Invalid input (quantity not a positive integer, same source/destination) is "refused".
Each stage retries up to 1h, then the flow reverses the failed stage plus earlier ones (newest first, stable references,
up to 1 day); reversing the failed stage is safe because reversing an unapplied operation is a no-op.
If reversal still fails after 1 day the status is `failed` with a "manual reconciliation needed" detail.
Resubmitting the same `transferId` never starts a second transfer.
Not verified: the 1h-exhaustion/reversal path (the test service's fault windows expired before the time bounds elapsed); retries over 503/504 faults were verified.
