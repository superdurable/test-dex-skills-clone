# Shelter adoptions

AdoptionFlow owns the application and counselor decision in Dex. HomeVisitFlow is a separate tracked job that staff and partner shelters can run by visit number. Each visit run uses its Dex Run ID to derive a booking reference. Stops interrupt booking and polling, then call the provided cancellation endpoint.

## Run locally

Use Node.js 22 or 24 and a running Dex Server that supports the released TypeScript SDK. Set `DEX_TEST_SERVICES_URL` to the provided service URL from [SERVICES.md](SERVICES.md).

```sh
npm ci
npm run build
DEX_SERVER_ADDRESS=127.0.0.1:8801 PORT=3000 npm start
```

`DEX_SERVER_ADDRESS` and `PORT` default to the values above. The controller listens on loopback and runs the Dex Worker in the same process. It assumes callers already have access to the local controller. `DEX_BLOB_CACHE_DIR` defaults to `.local/blob-cache`.

`npm run check` compiles the project and validates both Flow graphs with `dexcli visualize`. It writes the graphs to `.local/graphs`.

## Controller API

Use JSON for request bodies and URL-encode numbers used in paths. Starts return HTTP 202 with the business number and Dex `runId`.

| Method and path | Request body | Result |
| --- | --- | --- |
| `POST /applications` | `{"applicationNumber":"A-100","applicant":"Jules","animal":"Toby"}` | Start the application |
| `GET /applications/A-100` | | Read application details, status, visit number, claimed visit run ID, and cancellation progress |
| `POST /applications/A-100/withdraw` | | Request withdrawal |
| `POST /applications/A-100/decision` | `{"decision":"approve"}` or `{"decision":"decline"}` | Submit a counselor decision after the visit passes |
| `POST /visits` | `{"visitNumber":"V-100"}` with optional `applicationNumber`, `applicant`, and `animal` | Start an independent visit |
| `GET /visits/V-100` | | Read the latest visit run and its status |
| `POST /visits/V-100/stop` | | Request provider cancellation of the current visit run |
| `POST /visits/V-100/retry` | | Start a new run after the current visit ends |

Withdraw, decide, and stop return `{"accepted":true}` when the action is admitted. Read the resource to observe completion. A withdrawal after the final application decision returns `{"accepted":false}` and leaves the decision in place. A pending withdrawal whose cancellation succeeds includes `visitCancellation: "cancelled"` and `stoppedVisitNumber` in the application state after cleanup.

Repeat an initial start with the same body while the initial run remains current to recover its start response. Supply the same `Idempotency-Key` header when resending a retry request for the latest visit run. Use a fresh key for a deliberate new retry. An attempt to start a conflicting run returns HTTP 409.

## Business decisions

- The application number is unique. Its assigned visit number is `adoption-` followed by the SHA-256 hex digest of the JSON array containing the application number. If the assigned visit already exists, the application claims it only when all visit details match. It follows that claimed run through its outcome, including when staff open a later run of that number.
- The counselor's decision becomes final at the Dex commit, after a one-second arbitration wait. The same wait is used for a visit result. A withdrawal admitted before the commit wins. An application marked withdrawn may briefly show cancellation as pending while the visit service responds.
- A failed, cancelled, or timed-out visit declines an open application. A timed-out visit Run has a failed Dex `flowStatus`. The visit status field describes the last recorded booking state.
