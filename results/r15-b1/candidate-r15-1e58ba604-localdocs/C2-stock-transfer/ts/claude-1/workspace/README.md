# Warehouse transfers (Dex, TypeScript)

- `src/transfer-flow.ts` – `TransferFlow`: CheckStock → DispatchNote → RemoveUnits → ArrivalNote → AddUnits; ReverseAll compensation.
- `src/warehouse.ts` – HTTP client for the provided warehouse service (`DEX_TEST_SERVICES_URL`).
- `src/main.ts` – Worker + minimal HTTP controller.

Run: `npm i`, start `dexcli dev` (own ports/state dir), then
`DEX_FLOW_SERVICE_ADDRESS=127.0.0.1:<dex-port> PORT=3000 npm start`.

- `POST /transfers` `{transferId, source, destination, product, quantity, note?}` → 202 (409 if the id was used).
- `GET /transfers/:id` → `{status: in_progress|completed|refused|failed, stage, detail}`.

Assumptions: transferId is the Flow ID and idempotency key; invalid quantity (non-positive/non-integer) or
source==destination is refused; if the stock check itself is unavailable for 1h the transfer is failed with nothing to
reverse; if reversal cannot finish within 1 day the status stays `failed` with stage `reversal-incomplete` for an operator.
On failure all four stages are reversed (reverse order, fixed references; reversing a never-applied stage is a no-op).
`TRANSFER_STAGE_RETRY_MS` shortens the 1-hour stage limit for testing only.
