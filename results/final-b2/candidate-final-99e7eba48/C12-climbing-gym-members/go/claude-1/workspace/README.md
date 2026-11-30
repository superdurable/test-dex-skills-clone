# Gym desk (Dex, Go)

- `gym/flow.go` – `GymFlow`: one top-level Flow per gym (`gym-<id>`), opened on join, terminated on leave.
- `gym/service.go` – Worker + Client wiring and the actions staff trigger.
- `cmd/controller` – starts the app, runs every action, reads state back.

Run: `dexcli dev` (note the Server address), then `go run ./cmd/controller -server 127.0.0.1:8801`.

## Design
- Members: AttributeMap `members`, **one instance per normalized card** (trim, strip spaces, upper-case; instance = URL-escaped card).
  Lookup is a `GetAttributes` read of that instance only. Register/update lock and load only that instance, so different members never contend; two updates of one member: the second gets `ErrTryAgain` (lock conflict) and retries.
- Check-ins: `RecordCheckIn` RPC publishes to a Channel; one `appendCheckIns` Step takes up to the room left in the current 100-entry chunk, assigns sequence numbers, appends, archives the full chunk under a zero-padded token. Appends load only `current`.
- Paging: `ListCheckIns(before)` returns 100 entries newest first with sequence < `before` plus the next cursor. A cursor page is immutable. A nil cursor means the newest page (the starting point moves as check-ins arrive).

## Assumptions
- Card numbers: all whitespace removed, upper-cased. Waiver date is `YYYY-MM-DD` (or empty). Tier is free text.
- Check-in time is supplied by the caller (the controller uses a fixed clock); check-ins are not validated against the directory.
- Closing a gym uses `StopFlow` (terminate); data is then unavailable to this app (retained by Dex until its retention purge).
- One Flow per gym must fit the Server's per-run state limits for 300k members and millions of check-ins; I could not read the limit, so verify `limits.maxFlowStateBytes` of your Server. Check-in log has no retention.
- `dexcli visualize` was not completed (it hung here); Steps carry `dex:group`/`dex:explanation` directives.
