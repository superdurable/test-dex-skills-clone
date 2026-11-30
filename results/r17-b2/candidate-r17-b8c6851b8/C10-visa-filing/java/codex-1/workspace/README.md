# Visa applications

The application number identifies one Dex Flow. The controller starts it, reads its committed state, streams revisions, and accepts the traveler's pickup slot through a typed Flow RPC.

The Flow submits with a stable portal reference and five Dex attempts. It polls the portal using durable Timers and stores the latest check status. A separate three-day Timer marks an unresolved check overdue and starts a staff notification. Overdue checks continue to be polled. A refusal finishes the application, and an approval opens pickup scheduling. Recording the traveler's chosen slot finishes the application.

The 14-day Flow timeout records expiration, cancels outstanding business Steps, withdraws the known consulate case, and notifies the traveler. The controller reads Dex Attributes and waits on a committed revision counter for live updates.

## Run locally

Use JDK 17 or newer, Maven, and a Dex server. The Maven manifest pins the released Java Dex SDK to `1.45.2`. Build the executable JAR from this directory.

```sh
mkdir -p .work/java-tmp
mvn -Dmaven.repo.local="$PWD/.work/m2" package
```

Set `DEX_TEST_SERVICES_URL` to the supplied services URL. Start the controller with the address of your Dex server.

```sh
DEX_SERVER_ADDRESS=127.0.0.1:8801 \
  java -Djava.io.tmpdir="$PWD/.work/java-tmp" -jar target/visa-applications-1.0.0.jar
```

The controller listens on loopback. `VISA_PORT` defaults to `8080`. `DEX_CACHE_DIR` defaults to `.dex-cache`. `VISA_CHECK_POLL_SECONDS` defaults to `60` and can be set from 1 to 300 for faster local feedback. Both business deadlines stay fixed.

## Controller API

| Method and path | Behavior |
| --- | --- |
| `POST /applications` | Accepts `application_number`, `traveler`, and optional `documents` as a list of strings. Returns HTTP 202 with `flowId` and `runId`. Repeating the same application returns the existing run. Different input for the same number returns HTTP 409. |
| `GET /applications/{number}` | Returns the current phase, case number, consulate check status, pickup slot, and revision. URL-encode the application number when constructing this path. |
| `GET /applications/{number}/updates` | Sends an SSE `state` event with the current snapshot on connect, then sends newer committed snapshots until the business phase is terminal. Event IDs are state revisions. Reconnecting starts with the current snapshot. |
| `POST /applications/{number}/pickup` | Accepts `{"slot":"2026-12-03 14:00"}` after approval. Returns the committed completed state. The chosen slot can be submitted again with the same result. An ineligible phase or a different slot after completion returns HTTP 409. |

```sh
curl -sS -H 'Content-Type: application/json' \
  -d '{"application_number":"VISA-42","traveler":"Alex Doe","documents":["passport.pdf"]}' \
  http://127.0.0.1:8080/applications
curl -sSN http://127.0.0.1:8080/applications/VISA-42/updates
```

## Business assumptions and service guarantees

- The three-day clock starts when the portal accepts the submission. The check's status is the most recent portal observation. The three-day escalation keeps the application active, so a later approval or refusal can resolve the check.
- Application numbers are unique. The traveler supplies an opaque pickup slot label. Selecting it is the final business action. The provided services expose no slot inventory.
- The legal cutoff starts when Dex starts the run. The Flow's timeout makes the expired phase durable first. Withdrawal and traveler notification are separate, retried Steps, so either can progress independently. Withdrawal uses the case number returned by the portal. If every submission response is lost, the service contract offers no case lookup by submission reference.
- A repeated submission uses the same portal reference. Staff and traveler notifications can repeat after a lost response or a Worker failure before Dex commits the Step. The notification service contract provides no deduplication key.
