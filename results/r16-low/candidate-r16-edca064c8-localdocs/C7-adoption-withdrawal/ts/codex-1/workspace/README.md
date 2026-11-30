# Shelter adoptions

## Process model

An application is a Dex Flow keyed by application number. It starts or claims a
matching top-level home-visit Flow and tracks the exact run. Dex stores the
application, its current status, and the visit number stopped during withdrawal.
A pass opens counselor review. A fail, cancelled visit, expiry, or visit that
closes without a result declines the application with a reason.

A withdrawal commits the application's terminal business status immediately. If
a visit start is already in flight, the start reconciles before withdrawal
cleanup proceeds. Cleanup asks the tracked visit run to stop and waits for the
provider result before recording the stopped visit number and closing the Dex run.
A visit result and a proposed counselor decision each wait one durable second
before becoming final, giving concurrent withdrawals priority. After this
window, Dex commit order determines which action took effect.

A visit books once per Dex run using a stable reference, checks provider status
on a durable timer, and has a 21-day Dex timeout from its start. A stop or
timeout cancels pending visit work and runs provider cancellation. A visit
that has already completed at the provider keeps its result. An explicit retry
starts a fresh run with a new booking reference. Applications stay attached to
the original run.

## Run locally

Use Node.js 22 or 24, a running Dex server, and the supplied visit service.
From this directory, run:

```sh
npm ci
npm run build
DEX_SERVER_ADDRESS=127.0.0.1:8801 PORT=3000 npm start
```

The controller reads `DEX_TEST_SERVICES_URL` at startup. It binds to
`127.0.0.1` by default. Set `PORT` to a free port or to `0` to have the OS
choose one. The application logs the bound port after the Worker registers.
This is a trusted local controller. Deployments need their own authentication
and authorization at the controller boundary. With `dexcli` installed,
`npm run verify` compiles the application and renders both Flow definition
graphs under `dist/flows`.

## JSON controller

| Method and path | JSON body | Result |
| --- | --- | --- |
| `POST /applications` | `{"applicationNumber":"A-42","applicant":"Morgan","animal":"Fern"}` | Accept or replay the application start. |
| `GET /applications/A-42` | | Read application state, including visit outcome and withdrawal cleanup. |
| `POST /applications/A-42/decision` | `{"decision":"approve"}` or `{"decision":"decline"}` | Propose a decision. HTTP 202 means it is pending. |
| `POST /applications/A-42/withdraw` | | Withdraw or return the existing terminal state. |
| `POST /home-visits` | `{"visitNumber":"V-42"}`, with optional `applicationNumber`, `applicant`, and `animal` | Start or replay an independent visit. |
| `GET /home-visits/V-42` | | Read the latest visit run, including its `runId`. |
| `POST /home-visits/V-42/stop` | | Stop the current run. HTTP 202 means provider cancellation is pending. |
| `POST /home-visits/V-42/retry` | `{"previousRunId":"<runId from GET>"}` | Retry a closed visit under its original number. Repeating the same request returns the replacement while it is the latest run. |

A start with the same number and different details returns HTTP 409. A
decision attempted before the application reaches counselor review returns
HTTP 409. Application state includes `stoppedVisitNumber` once the tracked
visit confirms cancellation. A completed visit keeps its provider outcome.

Application-generated visit numbers use `adoption:<applicationNumber>`
when the number is safe for use in the provider's URL path. Other application
numbers use an `adoption-encoded:` prefix followed by base64url. To share a
partner-started visit, supply the generated visit number and all three matching
application fields. A number already used for an unrelated visit declines the
application with `visitOutcome: "number_conflict"`. Partner visit numbers accept
letters, digits, dots, underscores, colons, tildes and hyphens. A retry under the
same visit number is independent of any application that tracked its earlier
run.
