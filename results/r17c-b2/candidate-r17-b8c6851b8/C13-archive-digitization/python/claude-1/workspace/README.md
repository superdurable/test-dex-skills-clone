# Archive digitization on Dex

One Flow per collection (`digitization-<collection_id>`), two parallel lanes (OCR, color correction).
Each lane is a loop of one Step execution per box: wait (60 s durable Timer raced against a stop
message; none before box 0) -> call the service with reference `<flow_id>:<kind>:<box>` -> commit
progress and go to the next box. Progress commits with the Step result, so a restart never redoes a
finished box, and a repeated call for an unfinished box is deduplicated by the service reference.
The Flow completes when both lanes finish, stop, or fail.

Setup: `pip install -e .`; run `dexcli dev`; set `DEX_SERVER_ADDRESS` (default 127.0.0.1:8801) and `DEX_TEST_SERVICES_URL`.
Run: `python -m archive_digitization.worker`, then
`python -m archive_digitization.controller start|stop|status <collection_id> [box_count | all|ocr|color]`.

Assumptions: stop applies to both kinds unless a kind is given; stop never interrupts a box in
progress; a lane whose retries (6 h, backoff >= 60 s) run out is reported as state `failed`
(not `stopped_early`); one customer per deployment, so the 60 s pause applies per lane, not per collection.
