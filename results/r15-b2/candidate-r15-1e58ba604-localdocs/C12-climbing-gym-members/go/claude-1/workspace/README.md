# Climbing gym directory + check-in log (Dex, Go)

Run: `dexcli dev` (any free ports), then `go run ./cmd/controller -addr 127.0.0.1:<dex-port> [-checkins N]`.
The controller starts the process (Worker+Client), opens a gym, registers/looks up/updates members
(including concurrent desks), records check-ins, pages the log, and closes the gym.

Design
- `GymFlow` (`gym-<id>`) owns the gym lifecycle. Opening starts 16 `MemberDirectoryFlow` shards; closing
  terminates all shards and log segments and completes the gym.
- Members: one AttributeMap instance per member, key = card with all whitespace removed and upper-cased,
  shard = FNV hash of that key. Writes lock and load only that instance, so different members never block
  each other; same-member updates conflict -> retried, then `ErrBusy` ("try again"). Reads use a Client
  Attribute read of one instance (no Worker, no directory load).
- Check-ins: RPC publishes to a Channel (never conflicts); one Step assigns sequence numbers into 100-entry
  chunks. Every 50 full chunks (5,000 entries) are moved into an immutable `LogSegmentFlow`, because a
  single run holds at most 64 MiB of active state (millions of check-ins and 300k members do not fit one run).
- Pages: newest first, 100 per page, addressed by cursor (exclusive upper sequence number). `before=0` means
  newest; pass back `Page.Cursor` to re-read the identical page, `Page.Next` for the next older one.

Assumptions
- Card normalization removes all whitespace and upper-cases; gym ids are lower-cased `[a-z0-9-]`.
- Check-ins are not validated against the directory (card must be well-formed only).
- A check-in is confirmed when stored; it appears in the log shortly after (single sequencing Step).
  A full queue (1000 pending) gives `ErrBusyLog`: retry. Retrying a timed-out CheckIn can duplicate it.
- The first page re-read is stable only via its returned `Cursor`; a bare `before=0` call always shows newest.
- After a gym leaves, lookups/updates/check-ins return `ErrGymClosed`; closed runs are retained by Dex 7 days.
- Verified with a local `dexcli dev` (5,400 check-ins, concurrent registration and updates). No unit tests.
