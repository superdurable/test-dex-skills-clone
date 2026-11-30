# Survey fieldwork on Dex (Python)

- `app/flows.py`: `FieldworkFlow` (one panel; Flow ID = fieldwork number, `stop_fieldwork` RPC, 30-day Flow timeout whose handler stops the fieldwork at the panel) and `StudyFlow` (Flow ID = study number).
- `controller.py`: worker + actions (see its docstring). Setup: `python3 -m venv .venv && .venv/bin/pip install -r requirements.txt`; run a Dex server (`dexcli dev -dex-port N`), then `controller.py --address 127.0.0.1:N worker`.
- Panel service URL comes from `DEX_TEST_SERVICES_URL`.

Assumptions: fieldwork number is `FW-<study>-<panel>`; study start is idempotent per study number; study/fieldwork progress is polled (fieldwork 30 s, study 15 s) because others can start fieldwork directly; an externally stopped fieldwork counts as ended (status `stopped`); a running fieldwork under the same number with a different questionnaire is reported failed and never stopped by the study; a study finding a running matching fieldwork joins it. Reopening/retrying a fieldwork uses a new start (ID reuse allowed once the previous run ended).
