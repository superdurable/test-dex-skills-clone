# Warehouse transfer (Dex, Java)

Run: `mvn -q compile exec:java` with `DEX_SERVER_ADDRESS` (Dex server, default 127.0.0.1:8801),
`DEX_TEST_SERVICES_URL` (required) and `PORT` (default 8080).

- `POST /transfers` `{"transferId"?,"source","destination","product","quantity","note"?}` -> 202 (same transferId = same transfer)
- `GET /transfers/{id}` -> `{status: IN_PROGRESS|COMPLETED|REFUSED|FAILED, stage, detail}`

Flow `TransferFlow`: CheckStock (refuse if short) -> WriteDispatchNote -> RemoveUnits -> WriteArrivalNote -> AddUnits.
Each stage retries up to 1h; on exhaustion ReverseTransfer reverses all four stages in reverse order (up to 1 day), then FAILED.
Warehouse references are `<transferId>-<stage>` / `<transferId>-reverse-<stage>`, so repeats are never applied twice.

Assumptions: the stock check is the first Flow step (also retried up to 1h); all four stages are reversed on failure
(reversing never-applied ops is a no-op, and covers timeouts after apply); if reversal fails for 1 day the status is
FAILED with detail "reversal did not finish..." for manual reconciliation. The 1h/1d exhaustion paths were not run end-to-end.
