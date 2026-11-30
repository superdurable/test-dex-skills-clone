# Fieldwork studies (Dex, TypeScript)

Build/run: `npm i && npm run build`, then
`DEX_FLOW_SERVICE_ADDRESS=127.0.0.1:8801 DEX_TEST_SERVICES_URL=... PORT=8080 node dist/main.js`.

Controller (JSON over HTTP): `POST /studies`, `GET /studies/:n`, `GET /studies/:n/report`,
`POST /fieldwork`, `GET /fieldwork/:n`, `POST /fieldwork/:n/stop`, `POST /fieldwork/:n/retry`.

Design: `FieldworkFlow` (Flow ID = fieldwork number, 30-day Handler timeout that stops the panel fieldwork),
`StudyFlow` (starts all fieldwork, tracks via fast-path reports plus 60 s reconciliation from run status,
quick studies stop the rest). Fieldwork number = `FW-<studyNumber>-<panelId>`.

Assumptions: panel ids unique within a study; a stopped or timed-out fieldwork counts as "ended" and is reported
with that status; a fieldwork already running under the same number is joined; whoever starts fieldwork
directly must use `fieldworkStartOptions` (sets the 30-day timeout).
