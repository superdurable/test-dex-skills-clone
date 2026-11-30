# Warehouse transfer (Dex, TypeScript)

- `src/flow.ts` – `WarehouseTransferFlow`: CheckStock → WriteDispatchNote → RemoveSourceUnits → WriteArrivalNote → AddDestinationUnits.
  Each stage retries up to 1 hour (Dex retry policy); on exhaustion `ReverseTransfer` reverses every stage attempted
  (including the failing one, since a timeout may follow an applied change), retrying up to 1 day. All references are
  deterministic (`<transferId>:<stage>`, `<transferId>:reverse:<stage>`) so nothing applies twice.
- `src/warehouse.ts` – HTTP client for `DEX_TEST_SERVICES_URL`. `src/app.ts` – Worker + Client wiring. `src/main.ts` – controller.

Run: `npm install`, then `DEX_FLOW_SERVICE_ADDRESS=<dex addr> DEX_TEST_SERVICES_URL=... npm start` (PORT default 3000).
- `POST /transfers` `{transferId?, source, destination, product, quantity, note?}` → 202 (repeat with same id attaches to same run)
- `GET /transfers/:id` → `status` in_progress | completed | refused | failed, plus `detail`, `stagesAttempted`.

Assumptions: insufficient stock → `refused`; if the stock check itself is unavailable for 1h → `failed` (nothing to reverse);
if reversal fails for 1 day → status stays `failed` with a detail saying manual reconciliation is needed.
Transfer ID is the Flow ID (not reusable). `STAGE_RETRY_MS` / `REVERSAL_RETRY_MS` env vars override the 1h/1d budgets for testing only.
