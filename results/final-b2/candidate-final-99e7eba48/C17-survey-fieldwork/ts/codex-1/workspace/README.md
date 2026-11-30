# Survey studies with Dex

This is a local TypeScript/Dex application. It uses released `@superdurable/dex` 1.45.16, Node 22 or 24, and `dexcli` 1.48.0. No UI or real service is included. Use a trusted local shell: the controller does not authenticate or authorize callers.

## Run

```sh
npm ci
npm run check
mkdir -p definitions
dexcli dev --open=false --connectors-mcp=false --flow-rendering-dir definitions --zd-data-dir .dex-data
```

Use the Dex Server address printed by `dexcli dev` (it selects the next free ports), and keep a worker running in a second terminal:

```sh
export DEX_ADDRESS=127.0.0.1:8801
npm start -- worker
```

In another terminal with the same `DEX_ADDRESS`:

```sh
npm start -- start-study '{"studyNumber":"s1","questionnaire":"q1","kind":"full","panels":["a","fail:b"]}'
npm start -- study s1
npm start -- start-fieldwork '{"fieldworkNumber":"f1","panel":"a","questionnaire":"q1"}'
npm start -- fieldwork f1
npm start -- stop-fieldwork f1
npm start -- retry-fieldwork '{"fieldworkNumber":"f1","panel":"a","questionnaire":"q1"}'
```

`start-study` and `start-fieldwork` return the accepted Flow and run IDs. `study` reads the durable report after completion; while it is running the report is absent. Study-created fieldwork IDs are `fw-<base64url study number>-<1-based panel position>`. A retry creates a new run at the same fieldwork ID after any terminal state and requires the original input. Do not retry study-owned fieldwork until its study closes: the coordinator reads the latest run by ID, so an overlapping retry can change which attempt it observes. Starts reject reused study IDs. Panels must be unique nonempty strings, 2–500 per study. A questionnaire is represented by a nonempty identifier or text.

The panel-service substitute always returns 100, except a panel beginning `fail:` returns a failure. It finishes immediately; thus a normal demonstration will often finish all panels before a quick study observes its quorum. Stopping the Dex Flow cancels its active handler. There is no real respondent payment to stop. A real integration must implement cancellation of panel work and payment, idempotency and uncertain-outcome reconciliation; cancellation of the Dex Flow alone cannot guarantee external payment has stopped.

## Design and limitations

Study and fieldwork are independent top-level Flows because fieldwork has its own business number, operators, timeout and independent entry point. LaunchFieldwork starts each child with an ID derived from the study and panel position, a request ID derived from the full child input, disallowed reuse and a 30-day Dex Flow timeout. Launch retries reuse that identity. ObserveFieldwork polls child terminal state with heartbeats, counts successes and failures toward the threshold, and for a quick study cancels remaining children and reconciles their state and durable result before producing its report. The bounded report contains at most 500 panels. A full study waits for all jobs. A child with no result that fails or times out is reported as failed. A child externally canceled before quorum is a failure; one canceled during quick-study cleanup is reported as stopped.

This example has important limits: polling observes a quorum at its next scan, not precisely when the threshold is crossed, so it may allow additional fieldwork to run and pay until then. The start loop and reconciliation are sequential, so this delay grows with the panel count. The 30-day timeout is a Dex timeout and depends on the server operating; this example uses the fail policy. The fixed service completes immediately and does not exercise stop, timeout, retry, or cancellation races end to end. These limitations must be addressed and verified against a real panel service before use for paid fieldwork. The coordinator's polling and stop implementation also cannot distinguish an operator cancellation racing with its own cleanup after the quorum checkpoint.
