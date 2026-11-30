# Gym directory and check-in log (Dex, Python)

Run: `python -m gymdir.controller [server_address]` (default `localhost:8801`; use the address `dexcli dev` prints).
SDK: `dex-python-sdk==1.45.17`.

Design
- `GymFlow` (Flow ID `gym-<id>`): open on gym join, stopped on `close_gym`. Members are an AttributeMap with one instance per normalized card (trim all whitespace, upper-case). Lookups use a Client attribute read of that instance only; register/update RPCs lock and load only that instance. Lock conflicts are retried with backoff, then raised as `Busy` ("try again").
- Check-ins: RPC publishes to a Channel (no lock, no loss); one applier Step numbers them in order and appends to `LogSegmentFlow`s (100,000 entries each, 100-entry immutable chunks) via an idempotent RPC, then commits the new count. This keeps a gym's millions of check-ins out of one run's 64 MiB state limit. `close_gym` stops the gym Flow and all its segments.
- `log_page(gym, cursor)`: newest first, 100 per page, cursor = "entries before this seq". A page is fixed for a given cursor (immutable data); `LogPage.cursor`/`next_cursor` give stable cursors.

Assumptions
- Tiers: day-pass, standard, premium. Waiver date is an ISO date string. Check-ins are not required to match a registered member.
- Intake channel holds 1000 pending check-ins; beyond that `check_in` raises (resource exhausted) and the desk retries.
- 300k member records in one run are expected to fit the 64 MiB state budget (about 150 B each); a larger gym would need member sharding across Flows.
