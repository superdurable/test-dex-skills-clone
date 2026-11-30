# Purchase order process

This is a Java 17+ example using the released `io.superdurable:dex-sdk:1.45.2`. One Flow owns each purchase order. The controller starts the Flow, submits supplier confirmation or decline (each requires a 1–500 character note), submits buyer cancellation, and reads the durable outcome. An empty outcome means no decision has yet been committed. A successful action submission only means that its message was accepted; read the outcome to learn which event won. Calls after the Flow closes are rejected. The outcome remains readable until the run is purged.

## Run locally

Start `dexcli dev --flow-rendering-dir definitions`, and note its server and Web addresses. Build with Maven:

```sh
mvn compile dependency:build-classpath -Dmdep.outputFile=classpath.txt
java -cp "target/classes:$(cat classpath.txt)" example.Main 127.0.0.1:8803
```

Use the server address printed by `dexcli dev` in place of `127.0.0.1:8803` if needed. On Windows use `;` as the classpath separator. The interactive controller accepts:

```text
start|PO-1|Supplier A|100 widgets
confirm|PO-1|We accept
decline|PO-1|Out of stock
cancel|PO-1
state|PO-1
quit
```

Use a unique order ID; IDs cannot be reused. The start request ID is derived from all start fields. Start failures, including a conflicting ID, propagate to the caller; retry an uncertain start with the same ID and identical fields. The CLI prints errors and continues. It is a local demonstration without authentication; a production boundary must authorize supplier and buyer actions.

## Model and limits

The start Step waits on confirmation, decline, buyer cancellation, and a durable 48-hour Timer. It commits the selected outcome and routes to a separate fulfilment or close Step. Both external service functions are fixed successful stubs. Outcome is written before that downstream Step, so it survives downstream retries and remains readable after completion. There are no SubFlows, maps, locks, or external stores. RPCs only validate and enqueue; there is one consumer for each Channel. Step and RPC commits are durable, and late messages cannot change a selected outcome. A replacement Worker can resume the Flow. The fixed service functions have no real side effects; a real implementation needs bounded calls, idempotency keyed by order ID, and recovery for uncertain effects.

**Ordering limitation:** Dex `AnyOf` selects the Timer first when multiple conditions are ready, then Channels in declaration order. Confirmation precedes decline and buyer cancellation when those Channels are simultaneously ready. However, if multiple conditions become ready before the server selects a winner, Dex does not expose their original arrival times for comparison: a later confirmation can beat an earlier decline, and a fired Timer can beat an earlier queued answer. The Timer starts when the waiting Step is registered, which can be later than the start request. Consequently this implementation does not establish the requested strict first-arrival and exact 48-hours-from-placement guarantees in all races. The cancellation command is also asynchronous: it is queued immediately, with the outcome committed when the waiting Step executes. These limitations need an authoritative, timestamped arbitration mechanism before production use.

The demo does not enforce permissions and the fixed service result does not prove a real fulfilment integration. The local Dex Server's retention controls how long closed orders remain readable; configure retention to match the business requirement.

For a deadline-path check, keep the actual 48-hour duration in the Flow and skip the pending Timer on a test order:

```sh
dexcli flow skip-timer PO-1 --server 127.0.0.1:8803 --step-type AwaitResponse --condition-id response-deadline --yes
```
