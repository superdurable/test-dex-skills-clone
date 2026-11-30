# Visa applications

The Java worker runs one Dex Flow per application number. The controller starts applications, records a traveler's pickup slot after approval, and exposes the latest committed state and an update feed.

## Process

1. Submit to the consulate with the application number as its stable reference. Dex retries up to five attempts, then records `submission failed` and sends a staff notice.
2. Save the case number and look up the security check on a durable timer. Record the latest portal status separately from the application outcome. At three days after submission, record `check overdue` and send a staff notice. Continue checking until the consulate answers or the application expires.
3. A refused check closes the application as `refused`. Approval allows the traveler to choose a slot. The first accepted slot completes the application.
4. The Flow timeout expires unfinished applications 14 days after they start, including ones still under review. It records `expired`, ends active business steps, withdraws the case if one exists, and notifies the traveler.

State and its revision commit together in Dex. The update endpoint waits for a newer revision, then reads the latest committed snapshot. A caller can start with a snapshot and watch from its revision without a gap.

## Run locally

Use JDK 17 or later, Maven, and a Dex server that supports protocol 4. The app uses the released Maven Central package `io.superdurable:dex-sdk:1.45.2`.

```sh
mkdir -p target/tmp
MAVEN_OPTS="-Djava.io.tmpdir=$PWD/target/tmp" \
  mvn -Dmaven.repo.local="$PWD/target/maven-repo" package dependency:copy-dependencies
```

Point the worker at your Dex server. If you start a separate `dexcli dev`, choose unused gRPC and Web ports and give it its own `--zd-data-dir`. Keep the provided `DEX_TEST_SERVICES_URL` in the environment.

```sh
export DEX_SERVER_ADDRESS=127.0.0.1:8801
export VISA_HTTP_PORT=8080
java -Djava.io.tmpdir="$PWD/target/tmp" \
  -cp 'target/classes:target/dependency/*' agency.visa.Main
```

The controller binds to loopback. `VISA_POLL_INTERVAL` sets the lookup interval as an ISO-8601 duration and defaults to one minute. The first lookup runs immediately after submission. Use `VISA_POLL_INTERVAL=PT1S` for a quicker integration exercise. `VISA_CACHE_DIR` defaults to `.visa-cache`.

## Controller API

| Method and path | Request and result |
| --- | --- |
| `POST /applications` | Body with `applicationNumber`, `traveler`, and optional `documents` as a list of strings. Returns HTTP 202 with the application number and Dex run ID. An identical repeat returns that run ID while Dex retains the run. Different input with the same application number returns 409. |
| `GET /applications/{applicationNumber}` | Returns the committed snapshot, including `status`, `checkStatus`, `caseNumber`, `checkOverdue`, `pickupSlot`, `revision`, and `terminal`. URL-encode the application number as a path segment. |
| `POST /applications/{applicationNumber}/pickup-slot` | Body with a nonblank `slot` string. Returns the completed snapshot. A repeat with the committed slot succeeds. A different slot or a request outside the pickup stage returns 409. |
| `GET /applications/{applicationNumber}/updates?after={revision}` | Waits up to 25 seconds for a greater revision. Returns HTTP 200 with the latest snapshot or 204 when there is no newer snapshot. |

```sh
curl -fsS localhost:8080/applications -H 'Content-Type: application/json' \
  -d '{"applicationNumber":"VISA-42","traveler":"Alex Rivera","documents":["passport","photo"]}'
curl -fsS localhost:8080/applications/VISA-42
curl -fsS 'localhost:8080/applications/VISA-42/updates?after=0'
curl -fsS localhost:8080/applications/VISA-42/pickup-slot -H 'Content-Type: application/json' \
  -d '{"slot":"2026-12-03T10:00:00-08:00"}'
```

A screen reads the snapshot once, then sends successive update requests with the last revision it received. After 204, it keeps the same revision. This can coalesce intermediate changes. Stop when the snapshot is terminal. Later readers can get the final snapshot for the duration configured by the Dex server’s `retention.closedFlowDuration`.

## Assumptions and service guarantees

- Application numbers identify one application. A pickup slot is an identifier supplied by the traveler. Recording that selection completes the application.
- Three days starts at successful submission. An overdue check remains active, and `checkOverdue` records that the escalation occurred even if the consulate later decides the check. A terminal application keeps the last known portal status.
- Withdrawal and traveler notification run independently after expiry is recorded. Submission is deduplicated by the portal's reference. The other calls carry stable idempotency keys, but the notification service does not document deduplication, so a lost acknowledgement may produce a duplicate notice. Withdrawal needs a known case number. The portal offers no lookup by submission reference if it accepted a submission and every response was lost.

Validate the Flow definition with `dexcli visualize src/main/java/agency/visa/VisaApplicationFlow.java --json --lint app --out -`.
