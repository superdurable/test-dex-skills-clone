# Archive digitization (Dex, Rust)

One Flow per collection (`DigitizationFlow`, Flow ID `digitization-<collection_id>`).
`StartDigitization` fans out two independent lanes with `go_to_many`: `ProcessOcrBox` and
`ProcessColorBox`. Each lane processes one box per Step execution and loops to the next box,
so the lanes never wait for each other.

- **Pause**: from box 2 on, a lane's WaitFor is a durable 60 s Timer raced against the lane's stop Channel.
- **Exactly once**: the service reference is `digitize-<collection>-<kind>-<box>` (stable across retries,
  crashes, restarts). The done counter is committed together with the move to the next box, so a finished
  box is never started again; an interrupted box is re-sent with the same reference and the service ignores the repeat.
- **Stop**: RPC `StopDigitization` (`ocr` | `color` | `all`) sets a stop Attribute and wakes the lane.
  The lane lets the box in progress finish, then ends with state `stopped`.
- **Failure**: a box that keeps failing (8 attempts / 8 h) ends only its lane with state `failed`
  (reported as stopped early); the other lane continues.
- **End**: the Flow completes when both lanes ended (graceful completion).

## Run
    dexcli dev -dex-port 38101 -web-port 38102 -zd-data-dir ./data/dexcli
    DEX_SERVER_ADDRESS=127.0.0.1:38101 CONTROLLER_ADDR=127.0.0.1:38180 cargo run   # worker + controller
    curl -XPOST localhost:38180/digitizations -d '{"collection_id":"C-17","box_count":300}'
    curl -XPOST localhost:38180/digitizations/C-17/stop -d '{"kind":"ocr"}'     # or color / all (default all)
    curl localhost:38180/digitizations/C-17
Status: per lane `boxes_done`, `state` (running|completed|stopped|failed), `stopped_early`, plus `finished`.
`DEX_TEST_SERVICES_URL` must be set for the Worker.
