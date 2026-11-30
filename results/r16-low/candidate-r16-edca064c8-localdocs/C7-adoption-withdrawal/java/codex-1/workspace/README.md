# Shelter adoptions

Adoption applications and home visits are two independently tracked Dex Flows. Each stores its business state in Dex Attributes. An application assigns a reserved visit number, starts that visit with a stable request ID, and follows the run it started. Partner shelters can start standalone visits by number. Staff can stop a visit through its Flow, where cancellation is retried and confirmed with the visit service.

The application moves from home visit to counselor review after a pass. A failed, stopped, expired, or unavailable visit declines the application. A withdrawal is recorded immediately, wakes the waiting application, and closes it after any required visit cancellation is confirmed. A short durable decision window lets a competing withdrawal take priority. The counselor decision becomes final when Dex commits it.

Each visit books with a reference derived from its Dex run ID. Automatic booking retries reuse the reference. An explicit staff retry creates a new run and reference. The visit's 21-day Flow timeout stops polling and reconciles the service booking before closing. A visit already completed at the service keeps its result.

## Run locally

Use Java 17 or later, Maven, and a running Dex Server. Start a local Dex Server if you need one, choosing unused ports and a state directory for this instance.

```sh
dexcli dev --open=false --connectors-mcp=false --dex-port 18801 --web-port 18802 --zd-data-dir "$PWD/.dex-dev"
```

With `DEX_TEST_SERVICES_URL` set to the provided service, build and run the controller and Worker together.

```sh
mvn package
DEX_SERVER_ADDRESS=127.0.0.1:18801 SHELTER_HTTP_PORT=18080 \
  java -jar target/shelter-adoptions-1.0.0.jar
```

The default Dex address is `127.0.0.1:8801`. The controller defaults to `127.0.0.1:8080`. Set `SHELTER_HTTP_HOST` or `SHELTER_HTTP_PORT` to change the listener, and `SHELTER_DEX_CACHE_DIR` to change the default `.dex-cache` directory. The controller is intended for local or trusted callers. For staff access to historical results, set Dex's closed-run retention to your shelter's record retention period. The provider contract is in [SERVICES.md](SERVICES.md).

## Controller

Send JSON to the controller. A `202` acknowledges a durable start or action. Read state with `GET` to see the committed outcome. IDs accept letters, digits, dots, underscores, and hyphens, and start with a letter or digit.

| Method and path | JSON body or result |
| --- | --- |
| `GET /health` | Controller readiness |
| `POST /applications` | `{"applicationNumber":"A104","applicant":"Taylor","animal":"Juniper"}` |
| `GET /applications/{applicationNumber}` | Application details, status, visit outcome, visit run ID, and stopped visit number |
| `POST /applications/{applicationNumber}/decision` | `{"decision":"APPROVE"}` or `{"decision":"DECLINE"}` |
| `POST /applications/{applicationNumber}/withdraw` | No body needed |
| `POST /visits` | `{"visitNumber":"V208"}`. Optional fields are `applicationNumber`, `applicant`, and `animal`. |
| `GET /visits/{visitNumber}` | Current Dex run ID and lifecycle, visit details, status, and stop reason |
| `POST /visits/{visitNumber}/stop` | No body needed |
| `POST /visits/{visitNumber}/retry` | `{"runId":"<latest closed run ID>"}` |

For example, submit an application and read its state.

```sh
curl -sS http://127.0.0.1:18080/applications \
  -H 'Content-Type: application/json' \
  -d '{"applicationNumber":"A104","applicant":"Taylor","animal":"Juniper"}'
curl -sS http://127.0.0.1:18080/applications/A104
```

Use the same start payload to repeat a submission safely. For a visit retry, send the run ID of the visit you intend to replace. Resending that retry returns its replacement while that replacement is the latest run.

An application visit uses `adoption-<applicationNumber>`. Partner starts use their own numbers outside that reserved prefix. Staff can read or stop an application visit by number. Once the application is closed, staff can also retry the visit independently under the same number. The application keeps the result of its original visit run.

The decision window is at least one second. A withdrawal admitted before the relevant Dex decision commits wins over the visit result or counselor proposal. A finalized counselor decision is returned unchanged to a subsequent withdrawal request. Applications show `WITHDRAWING` while stopping a visit and `WITHDRAWN` once settled. `stoppedVisitNumber` is populated when withdrawal stopped the visit. A visit finished before it could be cancelled keeps its outcome.

The 21-day limit starts when Dex accepts the visit. Dex schedules the timeout durably. A Worker runs the timeout cleanup, including any service cancellation, before the visit closes.
