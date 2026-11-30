# Survey study fieldwork (Dex, TypeScript)

- `src/fieldwork.ts` – `FieldworkFlow` (Flow ID = fieldwork number): starts fieldwork on the panel service (reference = flowId:runId), polls with backoff, stops on request via the `requestStop` RPC, 30-day Flow timeout (Handler policy) that stops the panel and records the outcome.
- `src/study.ts` – `StudyFlow` (Flow ID = study number): admits panels, claims each fieldwork run by its run ID, monitors, stops remaining fieldwork for quick studies, builds the report.
- `src/controller.ts` / `src/main.ts` – minimal controller (HTTP JSON): `POST /studies`, `GET /studies/:n`, `GET /studies/:n/report`, `POST /fieldwork`, `GET /fieldwork/:n`, `POST /fieldwork/:n/stop`, `POST /fieldwork/:n/retry`.

Run: `npm install`, then `DEX_FLOW_SERVICE_ADDRESS=host:port DEX_TEST_SERVICES_URL=... PORT=3000 npm start`.
