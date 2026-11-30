# Gym directory and check-in log

Python 3.12 and the released `dex-python-sdk==1.45.17` are required. One `GymFlow` owns all data for one gym. `GymController` is the trusted boundary and exposes `open`, `member`, `put_member`, `check_in`, `page`, and `close`. It is a minimal programmatic controller, not a network API or UI. There are no external services to stub.

```sh
python3.12 -m venv .venv
.venv/bin/pip install -r requirements.txt
PATH="$PWD/.venv/bin:$PATH" dexcli visualize gym.py --schema-version 2.0 --json --out definitions/gym
dexcli dev --open=false --connectors-mcp=false --flow-rendering-dir definitions --zd-data-dir .dex-data
# In another terminal, use the server address printed by dexcli:
DEX_SERVER=127.0.0.1:8801 .venv/bin/python controller.py
```

The demo creates a uniquely named gym, creates and updates a member, accepts a check-in, closes the gym after draining accepted check-ins, and reads the retained log. Keep a Worker registered while using the controller; the example creates a Worker, Client, registry and cache together. The dev server retains closed runs according to its retention configuration.

## Contract and assumptions

- A gym ID identifies its single lifecycle; reuse is disallowed. Use a stable request ID when retrying an open. A closed gym's retained state can still be read until Dex retention removes it.
- Cards are stripped of leading/trailing whitespace and uppercased; empty cards and slashes are rejected. A SHA-256 key selects exactly one member map instance, so operations do not load the directory and different cards have independent locks. Hash collisions are checked. Internal spaces are significant.
- `put_member` creates at expected revision 0, otherwise requires the revision returned by the last read. A stale write returns `WriteResult(ok=False, reason='revision conflict')`; simultaneous attempts can also raise Dex `RpcLockConflictError`, which the caller should handle by rereading and retrying the desired change. All mutations must go through the trusted controller, which supplies the per-key lock and load. Authorization of staff and protecting direct Dex access are the host application's responsibility.
- Check-in time is supplied by the caller as an ISO 8601 timestamp with timezone. Membership need not exist for a check-in. The RPC returns acceptance into the durable queue; the log is updated asynchronously. Supply a unique request ID per check-in and reuse it only when retrying that same request. Log order is reverse durable acceptance/processing order, assumed to be the intended newest-first order, even if supplied timestamps are out of order.
- A page has at most 100 records. `page_token` identifies that exact snapshot page; pass it back to reread it, or pass `next_token` to read the next older page. Calling `page` without a token starts a new snapshot. Pages load at most two archived chunks and the current chunk, never the whole log. Entries are retained for the gym's lifetime and remain available for the server's closed-run retention period.
- Closing rejects subsequent check-in submissions, drains accepted messages, then completes the Flow. Member updates racing with closure may be accepted or rejected by Dex according to which operation commits first. A member exists only in the gym Flow.

The application assumes a trusted caller and local development configuration. It does not implement staff authentication or deployment. The short close-drain Step can retry while a backlog is being processed; check-in acceptance does not mean the entry has already reached a page.
