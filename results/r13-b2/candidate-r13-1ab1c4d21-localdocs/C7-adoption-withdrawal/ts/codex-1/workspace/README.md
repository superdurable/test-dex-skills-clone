# Shelter adoption workflow

An application is a Dex Flow keyed by its application number. It starts a separate HomeVisit Flow with visit number `adoption-<applicationNumber>`, stores the claimed run ID, and reads that exact run's result. Partners can also start their own visits by number. A duplicate number can serve the application only if its stored application number, applicant, and animal all match.

The visit Flow books once per run, checks the provider with a durable polling Timer, and has a 21-day Flow timeout. Staff stop and timeout both route through durable cancellation. The cancellation Step cancels by visit number and settles the original booking reference before the visit closes. This covers an in-flight booking and lets a subsequent retry book with a fresh reference. A visit retry starts a new run under the same number and keeps the original metadata. Applications follow the run they claimed. A failed, cancelled, or timed-out visit declines the application.

The application keeps a one-second durable admission window after observing a visit result or accepting a counselor decision. This defines simultaneous arrivals. A withdrawal accepted before the result is committed takes priority. The controller acknowledges counselor action as pending until that commit, after which a withdrawal has no effect. The state change and withdrawal admission share the same Dex Attribute lock. If withdrawal reaches the application before visit creation starts, the application closes immediately. If the start is already in flight, the application reconciles it and stops only the claimed run. Staff see the withdrawal immediately as `withdrawing` while cleanup is active, then as `withdrawn`. `stoppedVisitNumber` records a confirmed cancellation. When the visit already finished, the field is absent.

Both Flows persist their business state in Dex Attributes. Provider calls execute in retried Steps using the service specified in `SERVICES.md`. The controller is a trusted, loopback-only HTTP entry point. Closed records are readable for the Dex server's configured retention period.

## Run locally

Use Node.js 22 or 24, a compatible Dex Server, and the provided service URL. Run `npm ci` followed by `npm run build`. `npm run check` also validates both Flow graphs with the installed `dexcli`.

With an existing Dex server, set `DEX_SERVER_ADDRESS` to its gRPC address and run `npm start`. The default address is `127.0.0.1:8801`. Set `DEX_TEST_SERVICES_URL` to the supplied service base URL. The controller listens on `127.0.0.1:3000` by default. Set `PORT` to a free port or to `0` to select one automatically. `POLL_INTERVAL_MS` sets the polling interval and defaults to 2,000 milliseconds.

For an isolated server, choose free gRPC and Web ports and a fresh state directory. For example, if 18801 and 18802 are free, start Dex in a separate terminal.

```sh
mkdir -p .local
sh -c '
  echo "$$" > .local/dexcli.pid
  exec dexcli dev -dex-port 18801 -web-port 18802 \
    -zd-data-dir "$PWD/.local/adoption-state" -server-log-folder "$PWD/.local/adoption-logs" \
    -open=false -connectors-mcp=false
'
```

Then start the controller with `DEX_SERVER_ADDRESS=127.0.0.1:18801 npm start`. Stop each process through its own terminal. Set the Dex server's `retention.closedFlowDuration` to the shelter's record-retention period.

## Controller routes

Send JSON for requests with a body. In paths, substitute the URL-encoded business number.

| Method and path | Request and effect |
| --- | --- |
| `POST /applications` | `{"applicationNumber":"A-42","applicant":"Jamie","animal":"Maple"}` starts an application. A matching resend returns the same run ID while it is retained. |
| `GET /applications/A-42` | Reads the application, its visit number and run ID, its outcome, and any confirmed `stoppedVisitNumber`. |
| `POST /applications/A-42/decision` | `{"decision":"approve"}` or `{"decision":"decline"}`. An eligible application returns 202 with `decision_pending`. |
| `POST /applications/A-42/withdraw` | No body required. Returns 202 when accepted and 200 with `accepted: false` after a final decision. |
| `POST /visits` | `{"visitNumber":"V-42"}`. Accepts optional `applicationNumber`, `applicant`, and `animal`. |
| `GET /visits/V-42` | Reads the latest visit run. Append `?runId=...` to read a retained run by ID. |
| `POST /visits/V-42/stop` | No body required. Requests provider cancellation for the selected run and returns its run ID. |
| `POST /visits/V-42/retry` | `{"requestId":"retry-1"}` starts a new run after the prior one ends. Resend the same ID to replay the latest retry, and use a fresh ID for each new retry. |

Application and visit numbers are case-sensitive and exclude slashes, backslashes, colons, dollar signs, and control characters. The Dex Flow types are `AdoptionApplication` and `HomeVisit`. Their Flow IDs use the prefixes `adoption-` and `home-visit-` respectively.
