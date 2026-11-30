# Fieldwork studies on Dex

Install: `python -m venv .venv && .venv/bin/pip install -e .` (pins `dex-python-sdk`, `httpx`).
Needs `DEX_TEST_SERVICES_URL` (panel service) and a Dex server (`DEX_ADDRESS`, default 127.0.0.1:8801).

    fieldwork-controller worker
    fieldwork-controller start-study 1001 Q-brand quick north south east
    fieldwork-controller report 1001
    fieldwork-controller start-fieldwork FW-1001-north north Q-brand   # direct start by another team
    fieldwork-controller stop-fieldwork FW-1001-north
    fieldwork-controller get-fieldwork FW-1001-north

Design: `FieldworkFlow` (Flow ID = fieldwork number, top-level, 30-day Flow timeout with a handler that
stops the panel) and `StudyFlow` (Flow ID `study-<number>`; starts fieldwork in batches, polls claimed runs by
run ID, stops leftovers through each fieldwork's stop RPC when a quick study closes). The report is the
`study-state` Attribute (readable while running and after close) and the Flow's output.
Every starter of fieldwork must use `fieldwork_start_options` (30-day timeout, reuse only after close).

Assumptions: fieldwork number = `FW-<study>-<panel>`; "different details" = different panel or questionnaire
(joining a running fieldwork with equal details counts as admitted); a fieldwork stopped by someone else counts as
ended ("stopped"); a fieldwork run that closed without a result counts as failed; quick-study half is of all panels.
