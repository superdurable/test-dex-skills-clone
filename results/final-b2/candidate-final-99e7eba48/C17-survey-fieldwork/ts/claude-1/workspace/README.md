# Survey studies on Dex (TypeScript)

- `src/study-flow.ts` — `StudyFlow` (Flow ID `study-<studyNumber>`): starts one fieldwork per panel, closes full/quick, writes the report.
- `src/fieldwork-flow.ts` — `FieldworkFlow` (Flow ID = fieldwork number): polls the panel service, 30-day Flow timeout, reports to its study if any.
- `src/services.ts` — fixed-result panel service. `failing-*` panels fail; `pending-*` panels never end on their own (to exercise quick-study stopping).
- `src/controller.ts` — `SurveyController`: startStudy, getStudyStatus, getStudyReport, waitForStudyReport, startFieldworkDirectly, getFieldwork, retryFieldwork, stopFieldwork.
- `src/main.ts` — demo. `npm i && npm run build`, run `dexcli dev`, then `DEX_FLOW_SERVICE_ADDRESS=<server addr> npm start -- <runId>`.

Verify the graph with TypeScript 5 for the analyzer: `dexcli visualize src/study-flow.ts -json -out - -typescript-compiler <dir of typescript@5>`.
