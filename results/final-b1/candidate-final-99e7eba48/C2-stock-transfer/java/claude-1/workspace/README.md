# Stock transfer (Dex, Java)

`TransferFlow` moves a quantity of one product between two warehouses. `TransferController` starts it
(the only user action) and reads its state. `FixedWarehouseSystem` replaces the warehouse system
(stock is always 100, every call succeeds).

Commands
- Build: `mvn -q compile dependency:build-classpath -Dmdep.outputFile=target/cp.txt`
- FDG check: `dexcli visualize src/main/java/com/warehouse/transfer/TransferFlow.java --json --out target/fdg/transfer`
- Run: `dexcli dev -open=false`, then `java -cp target/classes:$(cat target/cp.txt) com.warehouse.transfer.Main [server]` (default `127.0.0.1:8805`).

Flow: CheckSourceStock -> WriteDispatchNote -> RemoveUnitsFromSource -> WriteArrivalNote -> AddUnitsToDestination.
Status (`transfer-status` attribute): IN_PROGRESS, COMPLETED, REFUSED, FAILED, with `transfer-detail`.

Assumptions
- Each stage retries up to 1 hour (backoff capped at 1 min). Then `ReverseTransfer` reverses the stages
  committed plus the next one (it may have been applied before a timeout), in reverse order, retrying up to 1 day.
  If that also fails, the transfer is FAILED with a detail saying manual correction is needed.
- The warehouse reference is `<flowId>:<stage>`; a reversal uses `<reference>:reversal`. `reverseOperation`
  is assumed to do nothing (and block a late arrival) when the original never applied.
- If stock drops below the quantity between the check and the removal, the transfer is undone and REFUSED.
- If the stock check itself cannot run for 1 hour the transfer is FAILED (nothing to reverse).
- Starting is idempotent by transfer ID. Invalid input (non-positive quantity, same warehouse) throws.
- Verified: compile, FDG valid, and a live run on `dexcli dev` (completed and refused paths). The 1-hour/1-day
  failure and reversal paths were not run against a failing system.
