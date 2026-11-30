# Travel assistant on Dex (Python, dex-python-sdk 1.45.17)

Files: `travel_flow.py` (the Flow), `app.py` (Worker process), `controller.py` (start + every user action + reads).
Setup: `python3 -m venv .venv && .venv/bin/pip install dex-python-sdk httpx`.
Run: `dexcli dev -dex-port P ...`; then `DEX_SERVER_ADDRESS=127.0.0.1:P python app.py`; then
`python controller.py start|send|stop|approve|reject|model|view|history|watch <employee> ...`.

Design: one Flow per employee (`travel-<employee>`, no timeout). Loop AwaitMessage -> CallModel -> CommitModelResult ->
tools -> CompactHistory. Queued messages = `inbox` Channel (FIFO, consumed only between answers).
Approval = Attribute state + `approvals` Channel; the booking/cancel Step only starts after the approval is committed
for that exact call id, with reference `<flow>:<call id>` (ids are ours, not the model's random ones), so Dex retries
after a 504 never double-book. Stop = transactional RPC under the state lock that cancels model call / read tool /
approval wait only; a started booking is never cancelled, its result is recorded, then the turn is settled.
History = 50-message chunks (sealed into an AttributeMap, open chunk in `tail`), read by page with the Client.
Model gets `summary` + unsummarized window (compacts at >40 messages down to 20 via the `summarize` model call).
Live text = `answer` Stream (`controller.watch`); view after reload = `view` (pending approval, queued messages) + `history_page`.

Assumptions: Stop mid-answer discards unfinished text and adds "[Answer stopped by the employee]"; model switch is read
when the next queued message starts; all retries of RPC use lock-conflict backoff; the whole history lives in Dex state
(64 MiB default per-run budget, ~100k short messages); approvals are bound to call id (shown in `view`).
