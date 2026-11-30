# Stock transfers (Dex, Java)

`StockTransferFlow` is one durable run per transfer (Flow ID `transfer-<transferId>`).
Dex SDK `io.superdurable:dex-sdk:1.45.2`; `dexcli` 1.48.0.

Flow: `CheckSourceStock` (refuse if short, nothing changed) → `WriteDispatchNote` → `RemoveFromSource`
→ `WriteArrivalNote` → `AddToDestination`. Each stage retries for 1 hour; if it still fails,
`ReverseAndFail` reverses every stage that may have been applied (retrying up to 1 day) and marks the
transfer FAILED. Status (`transfer-status`): IN_PROGRESS, COMPLETED, REFUSED, FAILED.
Warehouse references derive from the transfer ID and stage (reversals add `:reverse`), so no operation is applied twice.

`TransferController` starts a transfer and reads its state. `StubWarehouseService` returns fixed results.

    mvn compile
    dexcli visualize src/main/java/com/acme/transfers/StockTransferFlow.java --json --out build/fdg/stock-transfer
    dexcli dev            # in another terminal
    java --enable-native-access=ALL-UNNAMED -cp "target/classes:$(mvn -q dependency:build-classpath -Dmdep.outputFile=/dev/stdout)" com.acme.transfers.Main
