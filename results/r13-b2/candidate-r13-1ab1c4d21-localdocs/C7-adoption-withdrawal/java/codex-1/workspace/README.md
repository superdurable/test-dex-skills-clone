# Shelter adoptions

An application starts a separately tracked HomeVisitFlow and records the exact visit run it owns. It watches that run for a result. Pass opens counselor review. Fail or a visit that ends without a pass proposes a decline. A counselor's submission proposes approval or decline. The proposal settles after a one-second Dex timer. A withdrawal committed before settlement wins and closes the application as withdrawn. While the visit is unresolved, withdrawal also requests and reconciles the stop of the linked run.

HomeVisitFlow books and polls the provided visit service. The Dex run ID is part of the booking reference, so an execution retry reuses the reference and a staff retry creates a fresh one. A stop and the 21-day Dex timeout share the same cancellation path. The application state retains the stopped visit number once the service has confirmed cancellation.

## Run locally

Use Maven, JDK 17 or later, and a compatible `dexcli`. Build with `mvn package`. The executable JAR includes the released Java SDK `io.superdurable:dex-sdk:1.45.2`.

Point the controller at a running Dex server. For a fresh local server, use free ports and a dedicated state directory.

```sh
mkdir -p .dex/dev .dex/tmp
dexcli dev --dex-port 8801 --web-port 8802 --open=false --connectors-mcp=false \
  --zd-data-dir "$PWD/.dex/dev" --server-log-folder "$PWD/.dex/dev-logs"
```

Run the controller in another terminal with `DEX_TEST_SERVICES_URL` already exported to the provided service URL.

```sh
DEX_ADDRESS=127.0.0.1:8801 PORT=8080 \
  java -Djava.io.tmpdir="$PWD/.dex/tmp" -jar target/adoptions-1.0.0.jar
```

The controller listens on loopback. `DEX_CACHE` defaults to `.dex/cache`. `POLL_SECONDS` defaults to five and controls both status polling loops. The visit deadline is always 21 days from the start of its Dex run.

## Controller API

POST requests with JSON take `Content-Type: application/json`.

| Method and path | Request and result |
| --- | --- |
| `POST /applications` | `{"applicationNumber":"A-100","applicant":"Morgan","animal":"Hopper"}`. Returns `202` with the Flow ID and run ID. |
| `GET /applications/{number}` | Returns the application, assigned visit number, and current progress. |
| `POST /applications/{number}/decision` | `{"decision":"approve"}` or `{"decision":"decline"}`. Returns `202` when received for settlement, or `409` if review is unavailable or a decision was already received. |
| `POST /applications/{number}/withdraw` | Empty body. Returns `202` on acceptance or `200` if already closed. Read progress to check cancellation. |
| `POST /visits` | `{"visitNumber":"V-100","applicant":"Morgan","animal":"Hopper"}`. Applicant and animal are optional for direct starts. Returns `202` with the Flow ID and run ID. |
| `GET /visits/{number}` | Returns the latest run, its visit details, and its status. |
| `POST /visits/{number}/stop` | Empty body. Returns `202` while cancellation is pending or `200` with the existing terminal outcome. |
| `POST /visits/{number}/retry` | Empty body. Starts a new run under the same visit number after the previous run ends. Returns `202` with its run ID or `409` while another run is active. Reuse an `Idempotency-Key` header when resending the same retry. |

Application numbers use up to 100 ASCII letters, digits, dots, underscores, or hyphens, starting with a letter or digit. Visit numbers use the same format and may have up to 120 characters. The controller assigns `adoption-{applicationNumber}` to application visits and reserves that prefix for them. Staff may still look up, stop, and retry these visits by number. A retry creates a fresh visit run. The application continues to refer to the original run.

A counselor decision becomes final when the settlement Step commits. The one-second window gives a simultaneous withdrawal priority, including a withdrawal competing with an automatic decline from a failed visit. A visit stopped by staff or cancelled at its deadline also leads to a decline if the application remains open. If withdrawal wins, `progress.status` becomes `WITHDRAWN` immediately. `visitStopPending` indicates ongoing cleanup, and `stoppedVisitNumber` records the visit after cancellation is confirmed. If the provider had already finished the visit, this field stays empty. Closed state remains available for the Dex server's configured closed-run retention period.

## Verify the build and Flow definitions

```sh
mvn package
for flow in AdoptionApplicationFlow HomeVisitFlow; do
  dexcli visualize "src/main/java/shelter/$flow.java" --language java \
    --flow "$flow" --lint app --json --out - > "target/$flow.json" || exit 1
  jq -e '.valid == true' "target/$flow.json" || exit 1
done
```
