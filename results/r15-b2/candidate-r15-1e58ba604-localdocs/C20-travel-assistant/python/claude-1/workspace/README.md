# Travel assistant on Dex (Python, dex-python-sdk 1.45.17)

Files: `travel/flow.py` (the process), `travel/models.py`, `travel/worker.py`, `controller.py`, `scenario_test.py`.

Run (own `dexcli dev` on free ports, then Worker, then controller):

    uv venv .venv && uv pip install --python .venv/bin/python dex-python-sdk httpx
    dexcli dev -open=false -connectors-mcp=false -dex-port 28801 -web-port 28802 -zd-data-dir .dex-local/server
    export DEX_SERVER_ADDRESS=127.0.0.1:28801      # DEX_TEST_SERVICES_URL must be set
    .venv/bin/python -m travel.worker &
    .venv/bin/python controller.py start alice
    .venv/bin/python controller.py send alice "please book DX100"
    .venv/bin/python controller.py state alice      # pending approval, queued messages, recent history
    .venv/bin/python controller.py approve alice <call_id>   # or: decline / stop / model careful
    .venv/bin/python controller.py history alice [BEFORE_SEQ] [SIZE]
    .venv/bin/python controller.py watch alice 30   # live answer deltas
    .venv/bin/python scenario_test.py

Design: one Flow per employee (`travel-<employee>`, no Flow timeout). Messages go through a FIFO Channel
(`inbox`), so pending ones are visible after reload. Per turn: CallModel (streams to Stream `answer`) ->
CommitModelResult -> read tool, or WaitApproval -> RunBooking -> CommitToolResult. Every turn-state change
is under one Attribute lock (`turn`). Booking/cancelling needs `decide_approval` for that exact call id; the
service reference is the call id, so retries (including the 504 timeout_after_apply) apply once.
Stop cancels model/tool-read/approval Steps; RunBooking is not cancelable and its result is committed.
History: all messages are archived in 50-message pages (AttributeMap) + a tail; the model gets the summary +
recent window (Attribute). Switching model writes an Attribute read when the next answer starts.

Assumptions: one tool call per model answer; employee approval is the authenticated action of the controller
(no auth built); history lives in Dex state (64 MiB/run budget ≈ hundreds of thousands of short messages);
summaries trigger at 60 unsummarized messages, keeping the last 30 verbatim; booking retries run up to
30 minutes, then the outcome is recorded as unknown (reference kept); `send` has no client-side dedupe;
Stop/approve retry on lock conflict inside the controller. A summary failing leaves a longer window (cap 100).
