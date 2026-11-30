# Shelter adoption workflow

The Java controller serves JSON over HTTP. Dex stores the state of two independent Flows.

- An application starts or claims a matching home visit, follows that exact Dex run, and waits for a counselor after a pass. A visit that ends without a pass leads to a decline with the visit outcome recorded. A withdrawal immediately records the application's status and triggers cleanup if the claimed visit is active.
- A home visit books through the provided service using a stable reference for each Dex run. It polls with durable timers. A stop requests provider cancellation immediately and verifies cancellation again if booking was still in flight. A 21-day Dex timeout also requests cleanup. A staff retry creates a new run under the same visit number and uses a new booking reference.
- The application decides concurrent actions in Dex. A proposed decision settles after a two-second durable arbitration timer. A withdrawal accepted before the final decision commits takes priority, including during this window. An approval request is eligible only after the recorded visit pass. The first eligible counselor choice is kept.

## Run locally

Use JDK 17, Maven, and a Dex Server compatible with `io.superdurable:dex-sdk:1.45.2`. Build from this directory.

```sh
mvn -Dmaven.repo.local="$PWD/.work/m2" package dependency:copy-dependencies
```

If you need a local Dex instance, choose available ports and run it in its own terminal with local state. Use the Dex address printed at startup.

```sh
dexcli dev --dex-port 18801 --web-port 18802 --open=false --connectors-mcp=false \
  --zd-data-dir "$PWD/.work/local-dex" --server-log-folder "$PWD/.work/local-dex-logs"
```

Start the controller and Worker together. The controller listens only on loopback. This minimal controller assumes trusted local callers.

```sh
export DEX_ADDRESS=127.0.0.1:18801
export PORT=8080
: "${DEX_TEST_SERVICES_URL:?Set the base URL of the provided visit service}"
export DEX_TEST_SERVICES_URL
java -cp 'target/classes:target/dependency/*' shelter.ShelterController
```

`DEX_ADDRESS` defaults to `127.0.0.1:8801`. `DEX_CACHE_DIR` defaults to `.dex-cache`. `VISIT_POLL_SECONDS` defaults to 30 and controls the delay between provider status checks. It can be set to 1 when running against the accelerated test service. The visit deadline stays at 21 days. When it fires, a Worker cancels an incomplete visit and confirms with the provider. A pass or fail the provider already recorded is preserved.

## Controller API

| Method | Path | JSON body or response |
| --- | --- | --- |
| GET | `/health` | Controller readiness |
| POST | `/applications` | `{"applicationNumber":"A-100","applicant":"Sam","animal":"Pepper"}` |
| GET | `/applications/A-100` | Application, phase, visit outcome and run ID, and withdrawal cleanup status |
| POST | `/applications/A-100/decision` | `{"decision":"APPROVE"}` or `{"decision":"DECLINE"}` |
| POST | `/applications/A-100/withdraw` | Empty body |
| POST | `/home-visits` | `{"visitNumber":"V-200"}` with optional `applicationNumber`, `applicant`, and `animal` |
| GET | `/home-visits/V-200` | Latest visit run ID, submitted details, and state |
| POST | `/home-visits/V-200/stop` | Empty body |
| POST | `/home-visits/V-200/retry` | `{"requestId":"retry-1"}` |

Application visit numbers are generated as `HV-<applicationNumber>`. A visit already using that number can be claimed when all its submitted details match. A conflicting visit is left alone and the application records `VISIT_NUMBER_CONFLICT`. The application reads and stops its claimed run, even if staff later retry that visit number.

Starts, newly accepted withdrawals, and pending stops return HTTP 202. GET shows committed business state. The decision endpoint waits up to eight seconds for settlement. It returns HTTP 200 with the final phase or HTTP 202 if still pending. A counselor request returns 409 before a recorded pass, when it conflicts with another choice, or if a withdrawal wins. Once the decision commits, a withdrawal returns `ALREADY_DECIDED` and leaves the application as decided. While visit cleanup is running, the application shows `WITHDRAWN` with `withdrawalCleanup: PENDING`. On confirmation it records `STOPPED` and the `stoppedVisitNumber`. Other cleanup outcomes distinguish an already ended visit, no visit, and an unconfirmed cancellation.

Resend an identical start to get the same run while it remains the latest run for that number. Retry only after the latest visit run ends. Use a new request ID for a deliberate retry, and reuse it when resending that request. Application and visit reads are available while Dex retains their runs.

## Inspect the Flow graphs

```sh
mkdir -p target/flow-definitions
dexcli visualize src/main/java/shelter/AdoptionApplicationFlow.java --json \
  --out target/flow-definitions/AdoptionApplicationFlow
dexcli visualize src/main/java/shelter/HomeVisitFlow.java --json \
  --out target/flow-definitions/HomeVisitFlow
```

## Verification

Maven verification completed, and both Flow graphs rendered with zero diagnostics. End-to-end checks used an isolated Dex server and the visit service provided in `SERVICES.md`. They covered approval, counselor decline, visit failure, withdrawals concurrent with a visit result or counselor decision, withdrawal after a final decision, provider cancellation, standalone retry, visit identity conflicts, and an application retaining its original visit run. A counselor wait also survived replacing the Worker.

A scheduled withdrawal on application Flow `adoption-shelter-check-d97f4916-scheduled` (run `01a224e3-6125-77bb-b810-ca9246ac80a6`) recorded `HV-shelter-check-d97f4916-scheduled` as stopped and the provider returned `cancelled`. The 21-day deadline path was exercised by firing Dex's existing timeout early on `home-visit-deadline-1795915210` (run `01a224e3-6125-77bb-b810-ca8a36346ed6`). It ended as `TIMED_OUT` with provider status `CANCELLED`.
