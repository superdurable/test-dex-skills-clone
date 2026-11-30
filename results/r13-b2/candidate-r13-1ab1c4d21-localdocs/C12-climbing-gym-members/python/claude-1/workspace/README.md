# Climbing gym directory and check-in log (Dex, Python)

Install: `uv venv .venv && uv pip install --python .venv/bin/python -r requirements.txt` (dex-python-sdk 1.45.17).
Run: `dexcli dev -dex-port 18801 -web-port 18802 ...`, then `python controller.py --address 127.0.0.1:18801 worker`,
and the actions listed at the top of `controller.py` (open-gym, register-member, update-member, get-member,
check-in, log-page, close-gym). `gym/service.py` is the same API for programmatic use.

## Design
- `GymFlow` (`gym-<gym>`): one run per gym, owns the directory as an AttributeMap with one instance per member
  (key = card upper-cased, whitespace removed). Lookup reads only that instance (Client attribute read, no Worker);
  register/update RPCs lock and load only that instance, so different members never block each other. Two updates
  of one member: the second gets a lock conflict, retried with backoff, then `Busy` ("try again").
- `GymLogSegmentFlow` (`gymlog-<gym>-<n>`): the log is split into runs of 100,000 entries (a run's state limit is
  64 MiB, millions don't fit one). Appends are serialized by a COUNT lock and write one 100-entry chunk. A stale
  expected count is rejected, never applied. Reads are lock-free.
- Pages: `log_page(cursor)` returns seqs `[cursor-100, cursor)` newest first; `cursor=None` = newest page; use
  `next_cursor` for older. A page is fixed by its cursor, so re-reading it returns the same entries.
- `open_gym` starts the directory and segment 0; `close_gym` stops every segment and the directory. Reads and writes
  on a closed gym raise `GymNotFound`.

## Assumptions
- Directory of 300k members at ~100 B each stays under the 64 MiB run budget (about 30 MB).
- Check-ins don't require a registered member. Time defaults to now (UTC) if not given.
- Concurrent check-ins of one gym serialize on one lock and retry (up to 200 times with backoff); under extreme
  bursts a check-in may raise `Busy`. Check-in retries use one request id per segment attempt.
- Reopening a closed gym id starts empty (ID reuse allowed when not running).
- `get_member` etc. don't authenticate; no auth or UI was requested. Dex Web FDG annotations were not added.
