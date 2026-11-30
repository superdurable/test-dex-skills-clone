# Purchase order supplier answer (Dex, Python)

Files: `po/flow.py` (PurchaseOrderFlow), `po/app.py` (registry + Worker), `po/controller.py` (start, confirm, decline, cancel, read state), `e2e.py`.

Run: `dexcli dev --dex-port P --web-port W --zd-data-dir D`; then `DEX_SERVER_ADDRESS=127.0.0.1:P python -m po.app` (Worker) and
`python -m po.controller start PO-1 | confirm PO-1 "note" | decline | cancel | state PO-1`.
SDK: `dex-python-sdk==1.45.17` (see `requirements.txt`).

Assumptions
- Flow ID = PO number; starting twice is a no-op.
- 48h is a durable Timer. `answer_window_seconds` start input defaults to 172800; only tests shorten it.
- First committed event wins (confirm, decline, buyer cancel, timer). Answer RPCs share a lock with the deciding Execute, so a caller is told "accepted" only if it counts; later callers get accepted=False plus the final outcome (also after the run closes).
- Confirm vs decline arriving "at the same moment" (both queued before the decision commits) -> confirmation wins. Calls serialized by the lock are ordered by commit.
- Buyer cancel is an RPC feeding the same wait; the outcome is committed right after (poll `state`).
- Outcome (`confirmed|declined|cancelled`, note, reason supplier/buyer/timeout) is committed before fulfilment hand-over, so it is readable immediately; the closed run stays readable (default 7 days retention).
- Fulfilment is keyed by PO number, retried up to 10 times/30 min; if it still fails the order stays confirmed with fulfilment_status=failed (needs manual follow-up).
- No authentication or supplier/buyer identity checks.
