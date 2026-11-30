# Panel studies

A Study Flow assigns one fieldwork number per panel and fans out starts to independent Fieldwork Flows. Each study branch tracks its claimed Dex run and feeds one terminal result to the study's collector. The collector decides when a full study is complete or a quick study has reached its quorum. It durably requests that the remaining branches stop and waits for their final outcomes before publishing the report.

A Fieldwork Flow starts the survey with a stable provider reference, polls its status with durable timers, and sends explicit provider stops for operator requests and the 30-day deadline. Each run stores its business inputs and final outcome in Dex. Retrying a fieldwork number creates a new run with a new provider reference.

## Run locally

Install Node.js 22 or newer and `dexcli`. Set `DEX_TEST_SERVICES_URL` to the provided panel-service URL. Run `npm ci` and `npm run check` from this directory. The project pins the released `@superdurable/dex` TypeScript SDK.

Use an available Dex development server or start a separate one on free ports with its own directory. In this example, confirm that ports 18801, 18802, and 18080 are free first.

```sh
mkdir -p .local
dexcli dev --dex-port 18801 --web-port 18802 --zd-data-dir "$PWD/.local/dex-state" \
  --server-log-folder "$PWD/.local/dex-logs" --open=false --connectors-mcp=false
```

In a second terminal with `DEX_TEST_SERVICES_URL` set:

```sh
DEX_SERVER_ADDRESS=127.0.0.1:18801 PORT=18080 npm start
```

The process hosts both the HTTP controller and a Dex Worker. It binds the controller to loopback. The defaults are `127.0.0.1:8801` for Dex, `8080` for the controller, and a 10-second poll interval. Set `POLL_INTERVAL_MS=1000` for the accelerated test service if desired. The deadline is 30 days from Dex accepting each fieldwork run.

## Controller

Use JSON request bodies and percent-encode identifiers in controller URL paths. For direct fieldwork starts, use letters, digits, or `._~:-` in the fieldwork number so the panel service can address it as a path segment. An optional `Idempotency-Key` header lets Dex recognize a replay of the current start or retry. Use a fresh key for a deliberate new retry.

| Method and path | Input and result |
| --- | --- |
| `POST /studies` | `{"studyNumber":"S-101","questionnaire":"Survey text","kind":"quick","panels":["north","south","west"]}`. Returns the accepted study number and Dex run ID. |
| `GET /studies/{studyNumber}` | Returns the study input, its assigned fieldwork numbers, and the outcomes collected so far. |
| `GET /studies/{studyNumber}/report` | Returns 202 until ready, then 200 with the report. |
| `POST /fieldwork` | `{"fieldworkNumber":"FW-101","panelId":"north","questionnaire":"Survey text"}`. Starts a job or returns the existing job with matching inputs. |
| `GET /fieldwork/{fieldworkNumber}` | Returns inputs, the deadline, and current state. Add `?runId=...` to look up a specific retained run. |
| `POST /fieldwork/{fieldworkNumber}/stop` | Requests a stop of the current run. Poll its state for confirmation. An already ended run returns its outcome. |
| `POST /fieldwork/{fieldworkNumber}/retry` | Starts a fresh run after the previous run closes. Reuses its panel and questionnaire. |
| `GET /health` | Checks that the controller is accepting requests. |

## Assumptions

- Study numbers are unique, and a panel appears once per study. The questionnaire is the string sent to the panel service.
- Study fieldwork numbers have the form `FW-<encoded study number>:<encoded panel ID>`. If that number already exists with the same panel and questionnaire, the study follows its original run. A conflicting identity is reported as a panel failure. An operator retry creates separate work and leaves the study's result tied to the original run.
- Completion, failure, and an already stopped panel each count as an ended panel. A full report marks stopped work as failed and includes the reason. A quick report records confirmed stops by fieldwork number and includes any natural completions or failures that win the race with stopping.
- Reports and prior runs can be read for the Dex server's configured closed-run retention period.
