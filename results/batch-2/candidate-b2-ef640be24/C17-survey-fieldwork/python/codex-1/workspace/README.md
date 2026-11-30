# Survey studies with Dex

Python 3.11+, `dexcli`, and Dex Server are required. Install the released SDK with `python -m venv .venv && .venv/bin/pip install -r requirements.txt`. Start `dexcli dev --open=false`; set `DEX_ADDRESS` to its printed Dex Server address (default `localhost:8801`) in each shell. Run `.venv/bin/python app.py worker` in a separate terminal.

Examples:

```
python app.py start-study '{"number":"S1","questionnaire":"Q1","kind":"quick","panels":["A","B","C"]}'
python app.py report study-S1
python app.py start-fieldwork '{"number":"F1","panel":"A","questionnaire":"Q1"}'
python app.py fieldwork F1
python app.py stop F1
python app.py retry F1
```

Use `.venv/bin/python` for each command. Start commands return the Dex run ID; the study Flow ID is `study-` plus its number. Fieldwork started by a study has a deterministic number derived from the study and panel; it appears in the report. Fieldwork numbers supplied directly must be globally unique and must not collide with study-generated IDs. A study accepts 2–500 distinct panels. Full studies wait for all results; quick studies collect at least half and request stops for the rest, then wait for those jobs to finish before publishing the report. Simultaneous completions can make the report contain more than half. The 30-day deadline is a Flow timeout on each fieldwork run.

The panel service and stopping payments are fixed local functions, so this example does not connect to real panels or pay respondents. The fixed panel response is immediate, so running and stop/retry behavior cannot be demonstrated reliably without replacing the stub. Reports and fieldwork outcomes are retained Dex Attributes. There is no UI or authorization boundary; the controller is intended for local use.

Render graphs with `PATH=/opt/homebrew/bin:$PATH dexcli visualize app.py --flow Study --schema-version 2.0 --json --out study` and the same command with `--flow Fieldwork --out fieldwork` (adjust Python on PATH as needed).

Known limitations: this is a prototype. Retry is only accepted while a fieldwork Flow remains active; a failure is currently terminal, so retrying a failed fieldwork number is not implemented. Stop and completion races and timeout recovery have not been fully validated. Do not rely on the prototype to stop real respondent payments.
