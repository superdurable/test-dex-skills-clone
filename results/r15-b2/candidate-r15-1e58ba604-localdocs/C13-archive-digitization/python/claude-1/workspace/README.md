# Archive digitization (Dex, Python)

Run: `uv sync`, `dexcli dev` (note its gRPC port), then
`DEX_SERVER_ADDRESS=127.0.0.1:8801 CONTROLLER_PORT=8080 uv run python -m digitization.app`
(needs `DEX_TEST_SERVICES_URL`).

- `POST /digitizations {"collection_id","box_count"}` start (repeat-safe; Flow ID `digitization-<id>`)
- `POST /digitizations/<id>/stop` stop both kinds after their current box
- `GET /digitizations/<id>` -> per kind `boxes_done`, `state` (running/finished/stopped/failed), `stopped_early`

Design: one Flow per collection; two parallel Step loops (OCR, color) with one Step execution per box.
Box counter is committed with each box result; reference `<collection>:<kind>:<box>` makes repeats safe.
60 s pause = durable Timer before each next box (raced with stop). Box call has 45 min timeout/heartbeat.

Assumptions: the 1-minute pause is enforced per collection chain (not globally across collections);
stop applies to the whole digitization; a box failing for 24 h of retries marks that kind `failed`.
