# Shelter adoption workflows

Applications and home visits are two top-level Dex Flows. Each visit has its own number and lifecycle. The application starts or claims a matching visit, keeps its run ID, waits for its outcome, and opens counselor review only after a pass.

Withdrawal is accepted until the application commits its final decision. A short durable arbitration window lets a withdrawal take precedence over a competing counselor decision or visit failure. The application records withdrawal immediately, stops the claimed visit through its run-specific RPC, and shows the cancellation outcome. A stop admitted before booking prevents submission.

The visit books with a reference derived from its Dex run ID, polls the visit service on durable timers, and cancels through the provider on staff stop or its 21-day deadline. A retry starts a new run under the same visit number with a fresh booking reference.

## Build and run

Use JDK 17 and Maven. Maven resolves the released Java SDK `io.superdurable:dex-sdk:1.45.2` from Maven Central and copies the runtime libraries into `target/dependency`.

```sh
mvn package
mkdir -p target/tmp
: "${DEX_TEST_SERVICES_URL:?Set it to the supplied visit service URL}"
export DEX_SERVER_ADDRESS="127.0.0.1:8801"
export SHELTER_PORT=8080
java -Djava.io.tmpdir="$PWD/target/tmp" \
  -cp 'target/classes:target/dependency/*' shelter.ShelterMain
```

The controller binds to loopback. Set `SHELTER_PORT=0` to let the OS choose a free port. `SHELTER_POLL_SECONDS` defaults to 15 and can be lowered to 1 for the accelerated service. `SHELTER_CACHE_DIR` defaults to `.shelter-cache`.

To compile the application and check both Flow graphs with an installed `dexcli`, run `scripts/check`.

## Controller API

Send JSON for requests with an input body. Lookups and action responses return JSON.

| Method and path | Body or result |
| --- | --- |
| `POST /applications` | `{"applicationNumber":"A-42","applicant":"Ari","animal":"Milo"}` |
| `GET /applications/A-42` | Application details, phase, visit number and claimed run ID, visit outcome, withdrawal cleanup, and stopped visit number |
| `POST /applications/A-42/decision` | `{"decision":"APPROVE"}` or `{"decision":"DECLINE"}` |
| `POST /applications/A-42/withdraw` | No body required |
| `POST /visits` | `{"visitNumber":"V-42"}` with optional `applicationNumber`, `applicant`, and `animal` |
| `GET /visits/V-42` | Latest Dex run ID and run status, visit details and phase, and any stop reason |
| `POST /visits/V-42/stop` | No body required |
| `POST /visits/V-42/retry` | `{"previousRunId":"<latest closed visit run ID>"}` |

Starts and newly admitted actions return HTTP 202. An early counselor submission or conflicting identity returns HTTP 409. The counselor response confirms receipt. Read the application to see the final decision. A repeat withdrawal returns the current application, including the same stopped visit number once cleanup is complete. A late withdrawal returns `CLOSED` with the existing terminal application.

## Business rules used

- An application number identifies one application. Its visit number is `app-<applicationNumber>`. A partner visit with that number can be claimed when the application, applicant, and animal all match.
- The application follows the original claimed visit run. Staff can retry a closed visit independently using its retained visit number. A retry gets a fresh booking reference and leaves the application bound to the original run.
- A pending visit failure or counselor decision has a two-second Dex arbitration window. A withdrawal accepted before final decision commit wins. Final decisions stay in effect after commit. A failed, cancelled, expired, or unavailable visit declines the application.
- Withdrawal is visible immediately. `withdrawalCleanup` records `PENDING`, `STOPPED`, `NOT_NEEDED`, or `UNCONFIRMED`. `stoppedVisitNumber` is populated when the claimed visit is confirmed stopped. A visit already completed at the provider keeps its pass or fail result.
- The visit deadline is measured from its Dex run start. Its timeout handler ends pending work and cancels any submitted booking. A booking already admitted for submission keeps its stable reference through cancellation so a late booking cannot reopen the cancelled visit.
