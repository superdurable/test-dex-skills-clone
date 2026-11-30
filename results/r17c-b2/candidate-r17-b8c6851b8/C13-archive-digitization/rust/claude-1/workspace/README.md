# Archive digitization (Dex, Rust)

One Flow per collection (`digitization-<collection>`) runs two independent loops, OCR and color correction,
one Step execution per box. Each loop commits `boxes done` with the move to the next box, so a restart never
repeats a finished box. The service reference is `<flow-id>-<kind>-box-<n>`, so an interrupted box that is
repeated is ignored by the service.

Run (dexcli dev on its own port, then):

    export DEX_SERVER_ADDRESS=127.0.0.1:8801 DEX_TEST_SERVICES_URL=...
    cargo run -- worker                 # executes the Flows
    cargo run -- start <collection> <boxes>
    cargo run -- stop <collection>      # each kind finishes its current box, starts no other
    cargo run -- status <collection>    # boxes done, status and stopped_early per kind

Assumptions
- Boxes are numbered 1..=N; N is given at start.
- The 1-minute pause is kept per collection and per kind (a Timer before every box after the first). Two
  collections digitized at the same time are not coordinated with each other.
- A failed service call (e.g. quota exhausted) is repeated for the same box after a 1-minute pause, up to 60
  times, then that kind ends as `failed` (reported as stopped early). A stop wakes the pause, so no further call is made.
- A stop that arrives during a box lets that box finish; the next box is not started.
