# Gym directory and check-in log (Dex, Go)

- `gym/flow.go` – `GymFlow`: one long-lived Flow per gym (Flow ID `gym-<id>`), no Steps, state + RPCs only.
  - Members: AttributeMap `members`, one instance per canonical card (trimmed of all whitespace, upper-cased).
    Lookup/update load and lock only that instance; different members never contend.
  - Check-ins: AttributeMap `checkin-chunks` (immutable chunks of 100 + a mutable `current`), counter `next-checkin-seq` (also the append lock).
  - Paging is cursor based (`before` sequence): a page read with a cursor never changes.
- `gym/controller.go` – start Worker/Client, JoinGym (StartFlow), LeaveGym (StopFlow), RegisterMember, UpdateMember, GetMember, CheckIn, CheckInPage. Lock conflicts are retried with backoff.
- `cmd/gymctl` – CLI controller (`gymctl -addr HOST:PORT worker|join|leave|register|update|member|checkin|log`).
- Test: `GYM_DEX_ADDR=127.0.0.1:8801 go test ./gym`.

Assumptions: a left gym's ID cannot be reused; reads on a left gym return `ErrGymClosed`;
registering an existing card reports `exists` (no overwrite); updates are partial; check-ins need not belong to a registered member;
check-in time defaults to now; lock conflicts retry up to 12 times then surface to the caller.
