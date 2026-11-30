# Warehouse transfer

Java 17+, Maven, Dex Java SDK 1.45.2 and a compatible Dex server are required. The only user action is `TransferController.start`; `state` reads committed Flow Attributes even after completion. The caller must choose a unique transfer ID and retain the same request ID and identical request for retries. IDs cannot be reused. A successful start returns a Dex run ID. An unavailable or timed-out start has an unknown outcome; retry with the same IDs and input. Other Dex errors propagate as typed SDK exceptions.

The fixed warehouse returns 100 available units and accepts every operation without side effects. This is deliberately not an inventory simulation or real integration. The note is optional. There are no human actions after start.

## Run locally

```sh
mvn compile
dexcli visualize src/main/java/transfer/TransferFlow.java --schema-version 2.0 --json --out definitions/transfer
dexcli dev --open=false --connectors-mcp=false --flow-rendering-dir definitions
```

In another terminal, run a persistent worker:

```sh
mvn org.codehaus.mojo:exec-maven-plugin:3.5.0:java -Dexec.mainClass=transfer.Main
```

Start and read through the controller (each command also briefly runs a worker):

```sh
mvn org.codehaus.mojo:exec-maven-plugin:3.5.0:java -Dexec.mainClass=transfer.Main -Dexec.args='start transfer-1 request-1 west east widget 5 example'
mvn org.codehaus.mojo:exec-maven-plugin:3.5.0:java -Dexec.mainClass=transfer.Main -Dexec.args='state transfer-1'
```

Set `DEX_FLOW_SERVICE_ADDRESS` if the server uses a different address. Each process has its own `.dex-cache-<pid>` directory. The command interface demonstrates the controller, not a network service or UI.

## Process and operational limits

One Flow owns a transfer. Its initialization writes `in progress`; Check refuses insufficient stock before mutations. Dispatch, Remove, Arrival and Add are separate committed Steps, each with a one-hour retry budget. On exhaustion, recovery replays the uncertain stage with its original reference, then undoes it and every preceding stage in reverse order. The whole reversal uses one one-day retry budget. References include Flow ID, run ID, stage and direction; apply and undo have distinct references. Reverse is safe to repeat only if the warehouse atomically and durably deduplicates each reference, including concurrent calls and lost responses, and returns the original result on repeats. References must be retained for at least as long as a Flow can be retried or replayed. The original request must not be changed for a repeated reference.

The status remains `in progress` during recovery. Successful reversal records `failed / reversed`. Exhausted recovery records `failed / reversal unresolved; manual reconciliation required`; a day-long outage cannot be guaranteed to restore a remote system. Automated reconciliation has not been tested with a real warehouse. Replaying an uncertain stage can create that stage's effect during recovery if it had not happened before, so the real service must allow this operation to be applied and subsequently undone. If it cannot, it must instead offer authoritative lookup by reference or a conditional, atomic undo-by-reference operation. A late in-flight operation must be serialized with the same reference before its undo is acknowledged.

A stock read followed by later removal is not an atomic reservation. With concurrent transfers or other stock consumers, a real warehouse must provide an atomic availability check/reservation or conditional debit and define how reservations are released; the supplied fixed-result functions do not implement concurrency protection. Restoration also requires that compensation remains possible despite intervening warehouse activity. The requested external-operation contract alone does not provide those guarantees.

Dex retry `totalDuration` is checked after a failed attempt and starts when a worker first receives it; the last bounded attempt and queue delays can extend wall-clock completion beyond one hour or one day. When no worker takes a queued Step, its retry budget has not started. Therefore these policies are not strict wall-clock deadlines. Calls to a real warehouse must also have their own timeout, respect cancellation, and be safe when an attempt outlives its Dex deadline. The fixed functions return immediately.

Attributes hold the status and detail; no external store, Connector, Channels, timers, subflows, or additional user actions are required. Each effect has its own forward checkpoint, while one recovery Step shares a single reversal budget. No real provider or credentials are configured. Flow and Step names and DTO fields are durable identifiers and should remain compatible with open runs.
