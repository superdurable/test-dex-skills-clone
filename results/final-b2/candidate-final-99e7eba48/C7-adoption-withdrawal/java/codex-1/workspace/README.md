# Shelter adoption prototype

This Java application uses the released `io.superdurable:dex-sdk:1.44.0`. It contains two top-level Dex Flows. The application number and visit number are independently addressable (`application-<number>` and `visit-<number>`). The application starts its visit with a request ID derived from the complete visit input and disallows reuse of its identity. A visit started by a partner has no application recipient. No UI or real service is included.

A visit waits for `check-visit`; the fixed service returns fail for visit numbers beginning `FAIL-`, and pass for all others. Without a check it uses a durable 21-day timer and reports fail. Once a visit passes, the counselor can decide. A failed visit declines the application. Each application wait lists withdrawal first; if it and the other condition are both ready at selection, withdrawal wins. A decision already consumed remains final. Withdrawal during the visit requests a stop and records the visit number even if it has already closed in the race. Application and visit data are Dex Attributes and remain readable after completion until retention removes them.

## Run

Java 17 or later, Maven, and a compatible Dex server are needed. For local development, run `dexcli dev --flow-rendering-dir definitions` in a terminal. Use the printed server address in a second terminal:

```sh
mvn compile exec:java -Dexec.args=127.0.0.1:8801
```

Enter commands on standard input, using single-token identifiers:

```text
start A1 Alice Cat V1
application A1
check-visit V1
application A1
decide A1 approve
application A1
start-visit V2
visit V2
stop-visit V2
withdraw A1
quit
```

Use `decide A1 decline` for a counselor decline, and `help` for the complete command list. `check-visit` is a request to retrieve the fixed service result, not a simulated passage of 21 days. Requests are asynchronous; reads can show the previous state until the worker completes the next Step. The controller is a local trusted boundary and has no authentication.

Regenerate the graphs with:

```sh
dexcli visualize src/main/java/shelter/AdoptionFlow.java --schema-version 2.0 --json --out definitions/adoption
dexcli visualize src/main/java/shelter/HomeVisitFlow.java --schema-version 2.0 --json --out definitions/visit
```

## Known gaps

This is an incomplete prototype, not a complete implementation of the requested operational contract. A visit stopped directly by the visit team does not report that stop to the application; the application remains pending and requires reconciliation. The controller does not expose a retry operation for a failed visit. The timer starts when the visit reaches its waiting Step, so worker outages before that Step can extend the time past 21 days from the start. A fixed service and a local controller do not implement dispatch cancellation in an actual visit service. The implementation has not been verified end to end under concurrent withdrawal and result/decision races or across worker restarts. In particular, production use needs a design and real-server tests for these cases and for idempotent reporting/reconciliation after a cross-Flow call succeeds but its Step does not commit.
