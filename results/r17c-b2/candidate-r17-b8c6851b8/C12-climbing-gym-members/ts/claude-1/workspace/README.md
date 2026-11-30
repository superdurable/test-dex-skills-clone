# Climbing gym directory and check-in log (Dex, TypeScript)

Build: `npm install && npm run build`. Demo: `DEX_SERVER_ADDRESS=host:port node dist/main.js`.
Test (needs a Dex server): `DEX_SERVER_ADDRESS=host:port npm test`.

Design
- `GymFlow` (`gym.<id>`): the member directory. Members live in a hash-partitioned AttributeMap
  (256 partitions by FNV-1a of the canonical card = trimmed-of-all-whitespace, upper-cased).
  Register/update RPCs lock and load only that partition; lookups use Client `getAttributes` of one partition.
  Concurrent updates of one member serialize on the partition lock; lock refusals are retried, then `TryAgainError`.
- `CheckInLogFlow` (`gym.<id>.log.<n>`): the log, in segments of 10,000 entries (Dex limits one run to 64 MiB).
  A segment has an immutable archive of 100-entry chunks plus a `current` chunk. Pages = chunks, newest first;
  only the newest page changes, older pages are stable. Token = `segment:chunk`.
- Leaving a gym terminates the directory first (blocking new segments), then every segment.

Assumptions: check-ins are not validated against the directory; waiver date is `YYYY-MM-DD`; update is a partial patch;
gym ids match `[A-Za-z0-9_-]+`; a check-in racing `leaveGym` could in rare cases start a stray segment (a repeated `leaveGym` removes it).
