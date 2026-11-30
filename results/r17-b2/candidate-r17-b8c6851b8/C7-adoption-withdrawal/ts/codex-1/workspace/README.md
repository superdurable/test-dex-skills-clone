# Shelter adoptions

The adoption flow owns the application record. It starts a top-level home visit,
checks the identity of an existing job when there is a start conflict, and tracks
the exact Dex run it claims. It polls that run for a terminal result. A pass opens
counselor review. Other visit outcomes decline the application with a reason.

Withdrawals commit immediately. A short durable window lets a withdrawal take
priority over a visit result or counselor decision during settlement. A withdrawal
during a visit starts durable cancellation of the claimed run. The application's
record shows when cancellation is pending and which visit number was stopped.

The visit flow owns provider booking, polling, and cancellation. Booking retries
use a stable reference per run. A Dex flow timeout initiates cleanup after 21 days.
The same visit number can be opened again by the visit team after the previous run
ends, with a new booking reference.

## Run locally

Use Node.js 22 or 24 and a running Dex server. The project pins the released
`@superdurable/dex` SDK at 1.45.17 and was checked with `dexcli` 1.48.1.

```sh
npm ci
npm run verify
```

If you need a local Dex server, run the following in a separate terminal and
choose free gRPC and Web ports. Use the gRPC address printed by Dex for
`DEX_SERVER_ADDRESS`.

```sh
dexcli dev --dex-port 18801 --web-port 18802 --zd-data-dir "$PWD/.dex-local/zd" \
  --flow-rendering-dir "$PWD/.dex-local/graphs" --connectors-mcp=false --open=false
```

With `DEX_TEST_SERVICES_URL` set to the provided service, start the worker and
controller together.

```sh
DEX_SERVER_ADDRESS=127.0.0.1:18801 PORT=3000 npm start
```

The controller binds to `127.0.0.1` by default and assumes trusted callers on
that interface. Dex keeps the application and visit records according to its
closed-flow retention setting. Set server retention to the shelter's required
record lifetime.

## HTTP controller

Send JSON for requests that have a body. Start responses return the Dex run ID.
Read endpoints include the workflow state and Dex run status.

| Method and path | Body or behavior |
| --- | --- |
| `POST /applications` | `{"applicationNumber":"A42","applicant":"Avery","animal":"Maple"}` |
| `GET /applications/A42` | Application status, visit number and run ID, and withdrawal cleanup status when applicable |
| `POST /applications/A42/decision` | `{"decision":"approve"}` or `{"decision":"decline"}` |
| `POST /applications/A42/withdraw` | Withdraw an open application |
| `POST /visits` | `{"visitNumber":"V17"}` with optional `applicationNumber`, `applicant`, and `animal` |
| `GET /visits/V17` | The latest run for the visit number |
| `POST /visits/V17/stop` | Request provider cancellation for the current run |
| `POST /visits/V17/retry` | Reopen a closed visit with the stored details |

An application determines its visit number as `adoption-<applicationNumber>`.
A partner can pre-start that number with the same application number, applicant,
and animal. A different identity at the same number produces an application
decline with `visitResult: "identity_conflict"`. A visit that ends without a pass
also declines the application. Retrying a visit opens a new run for the visit
team. Applications keep the original claimed run.

A decision response with `accepted: true` confirms receipt. The final decision
is visible in the application state after settlement. A withdrawal admitted
before settlement wins. Both visit results and counselor decisions get a
one-second durable settlement timer. A withdrawal after settlement leaves the
final outcome unchanged.

After withdrawal, `visitCancellation` shows whether cleanup is pending, the
visit was stopped, the visit had already ended, or a stop could not be
confirmed. `stoppedVisitNumber` is set when the stop is confirmed. The visit's
21-day Dex timer starts cleanup using a worker. A visit with no provider result
at that point closes as `timed_out` once cancellation is confirmed.

For safe resubmission of a decision or retry after a lost HTTP response, send
the same `Idempotency-Key` for the same action. For a deliberate new retry,
send a fresh key. Dex start deduplication tracks the latest run for a visit
number.
