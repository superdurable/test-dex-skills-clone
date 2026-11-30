# Visa applications

One Dex Flow owns each application. A stable reference protects submission retries. The Flow records the case number, polls the consulate with durable timers, and records the latest observed check status. At three days it records an overdue check and alerts staff once in the normal execution path. An overdue check remains active so a later result can still be acted on. A refused check or five explicit submission refusals end the application. A traveler selecting a pickup slot completes an approved application.

A 14-day Dex Flow timeout records expiration and cancels outstanding processing. Dedicated Steps withdraw the case and notify the traveler. The expiration applies to the entire application, including the wait for a pickup slot. The controller reads committed Attributes for both snapshots and live updates.

## Run locally

Use JDK 21 or newer, Maven, and a Dex Server that supports protocol 4. The app uses the released Maven Central package `io.superdurable:dex-sdk:1.45.2`. It reads the portal and notification service address from `DEX_TEST_SERVICES_URL`.

Set `DEX_SERVER_ADDRESS` to your Dex gRPC address. It defaults to `127.0.0.1:8801`. The controller listens on loopback at `VISA_PORT` (8080 by default) and uses `DEX_CACHE_DIR` for the Dex blob cache (`.dex-cache` by default).

```sh
mvn -B package dependency:build-classpath -Dmdep.outputFile=target/classpath
mkdir -p target/tmp
java --enable-native-access=ALL-UNNAMED -Djava.io.tmpdir="$PWD/target/tmp" \
  -cp "target/classes:$(cat target/classpath)" visa.Main
```

## Controller

```sh
BASE=http://127.0.0.1:8080

curl -sS -X POST "$BASE/applications" \
  -H 'Content-Type: application/json' -H 'Idempotency-Key: file-A-101' \
  -d '{"applicationNumber":"A-101","traveler":"Sam Rivera","documents":["passport.pdf"]}'

curl -sS "$BASE/applications/A-101"
curl -sSN "$BASE/applications/A-101/events"

curl -sS -X POST "$BASE/applications/A-101/pickup" \
  -H 'Content-Type: application/json' -d '{"slot":"2026-12-10T15:00:00Z"}'
```

Use one application number per application. Reuse the start idempotency key with the same request if the result is unknown. Pickup accepts the first selection after approval and before the deadline. A repeat of the accepted selection returns success. Use a URL-encoded application number in the route.

The events endpoint sends the current committed snapshot on connection, then sends newer snapshots as `state` events. It can coalesce fast changes and closes after the final snapshot. Reconnect after an interrupted stream to get the latest state. A client using EventSource can close it when `finished` is true.

## Assumptions and provider guarantees

- The three-day clock starts when Dex records a successful submission. The portal only exposes its current result, so the deadline assessment uses what the lookup at the cutoff observes. Production polling runs immediately after submission and then once a minute, with a wakeup scheduled at the three-day boundary.
- A pickup slot is a supplied identifier. The service contract provides no slot inventory or reservation API, so selection is recorded in Dex and finishes the application. The loopback controller is intended for trusted callers.
- Dex records expiration as a business outcome and runs withdrawal and notification as cleanup. A Worker must be available to run cleanup. Pickup admission checks the application deadline independently of the timeout handler.
- After an ambiguous submission response, the original reference is reused to recover the case number. At expiration, this can submit and immediately withdraw a case if the original request never reached the portal. The portal provides no lookup by reference.
- The portal documents deduplication for submissions. Notice and withdrawal calls send stable idempotency keys, but the service contract gives no deduplication guarantee for those endpoints. A retry after an ambiguous response can repeat a notice.
