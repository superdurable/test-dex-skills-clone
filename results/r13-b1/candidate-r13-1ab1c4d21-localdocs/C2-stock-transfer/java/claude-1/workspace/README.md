# Warehouse transfer (Dex, Java, SDK io.superdurable:dex-sdk 1.45.2)

Run: `mvn -q package && DEX_SERVER_ADDRESS=127.0.0.1:8801 PORT=8080 mvn -q exec:java` (needs DEX_TEST_SERVICES_URL).
- `POST /transfers` `{transferId?, source, destination, product, quantity, note?}` -> 202 (starts the Flow; Flow ID = transferId)
- `GET /transfers/{id}` -> `status` in_progress | completed | refused | failed, plus `detail`, `stagesDone`.

Design: `TransferFlow` Steps CheckStock -> WriteDispatchNote -> RemoveUnits -> WriteArrivalNote -> AddUnits.
Each warehouse call uses a fixed reference `<transferId>:<stage>`; retries up to 1 hour (backoff 1s..30s). On exhaustion
`ReverseStages` reverses the failing stage and all earlier ones, newest first, with references
`<transferId>:reverse:<stage>`, retrying up to 1 day, then sets failed. If the reversal itself runs out, `MarkReversalIncomplete`
sets failed with a "manual reconciliation" detail.

Assumptions: the stock check also retries 1 hour; if the warehouse stays down, the transfer is failed (nothing to reverse).
A submitted transferId reused with a different payload is treated as the same start. Dex Flow status for refused is COMPLETED,
for failed is FAILED; staff read the `transfer-status` attribute via the controller. Env STAGE_RETRY_SECONDS / REVERSAL_RETRY_SECONDS
shorten the windows for testing only (defaults 3600 / 86400).
