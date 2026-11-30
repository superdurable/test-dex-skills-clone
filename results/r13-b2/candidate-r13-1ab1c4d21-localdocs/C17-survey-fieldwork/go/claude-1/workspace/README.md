# Study fieldwork on Dex (Go)

- `fieldwork/studies/fieldwork.go` – `FieldworkFlow`: Flow ID = fieldwork number; starts fieldwork at the panel service
  (reference = FlowID/RunID), polls with backoff, stops on request, 30-day Flow timeout handler stops it.
- `fieldwork/studies/study.go` – `StudyFlow` (ID `study-<number>`): starts a fieldwork Flow per panel (`FW-<study>-<panel>`),
  polls their results, closes full/quick, stops what is still going for quick studies, stores the report (read via `GetStudy` RPC).
- `fieldwork/cmd/controller` – worker + HTTP controller. Env: `DEX_TEST_SERVICES_URL` (required), `DEX_ADDRESS` (default 127.0.0.1:8801), `LISTEN_ADDR` (default 127.0.0.1:8080).

Endpoints: `POST /studies`, `GET /studies/{n}`, `GET /studies/{n}/report`, `POST /fieldwork`, `GET /fieldwork/{n}`,
`POST /fieldwork/{n}/retry`, `POST /fieldwork/{n}/stop`.

Assumptions: a fieldwork stopped by someone else counts as "ended" for a study; a study joins fieldwork already running under
the same fieldwork number; retry starts a new run of the same Flow ID only when the previous run ended; stop for a number with
no running Flow is sent straight to the panel service; quick-study stragglers that ended before the stop arrived are reported as ended.
Not verified: the quick-study stop path (test service fieldwork finishes too fast to exercise it).
