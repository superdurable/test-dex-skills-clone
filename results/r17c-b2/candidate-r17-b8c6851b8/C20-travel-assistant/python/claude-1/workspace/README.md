# Travel assistant on Dex (Python)

One long-lived Flow per employee (`travel-assistant-<employee>`), `travel_assistant/flow.py`.

Run (Dex server address in `DEX_SERVER_ADDRESS`, services in `DEX_TEST_SERVICES_URL`):

    python -m venv .venv && .venv/bin/pip install -e .
    dexcli dev -dex-port 18801 -web-port 18802 -zd-data-dir .dev/state   # or any Dex server
    DEX_SERVER_ADDRESS=127.0.0.1:18801 .venv/bin/python -m travel_assistant.worker
    C="python -m travel_assistant.controller --employee ada"
    $C start; $C send "book flight DX100 on 2026-12-14"; $C view   # shows request_id to approve
    $C approve <request_id> | $C decline <request_id> | $C stop | $C model careful
    $C history [--page N]   # 50 messages per page, oldest first, default newest page
    $C live --seconds 10    # live answer text

Design: inbox Channel (FIFO queue, shown after reload by `view`); history = sealed 50-message pages in an
AttributeMap plus an open tail page; model sees summary + `recent` window only (compaction after 40).
Model call, tool calls and state commits are separate Steps; commits share a lock on the turn
state. Approval is bound to a `request_id`, consumed once; the same id is the booking
`reference`, so a timed-out booking retried by Dex is one booking. Stop cancels model call, read tools and
approval wait; an approved write (admitted) is not cancelled and its result is recorded.
