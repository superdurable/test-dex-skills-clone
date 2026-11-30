# Travel assistant

Python 3.11+ and Dex Server are required. Install with `python -m venv .venv` and `.venv/bin/pip install -r requirements.txt`. Start the local stack with `dexcli dev -open=false -connectors-mcp=false`, then run an application that opens `TravelController` (default server `127.0.0.1:8801`). Use a distinct cache directory for each process. Close the controller when finished.

```python
import asyncio
from controller import TravelController

async def main():
    c = await TravelController().open()
    try:
        await c.start('employee-123')
        # Wait for snapshot.state to exist before sending the first action.
        await c.send('employee-123', '/tool book_flight {"flight":"FIXED-123"}')
        # Once snapshot.pending_interrupts contains a request, display its
        # tool_name and arguments and obtain this employee's decision:
        s = await c.snapshot('employee-123')
        if s.pending_interrupts:
            await c.approve('employee-123', s.pending_interrupts[0].interrupt_id, True)
        page = await c.history('employee-123')
        print(page)
    finally:
        await c.close()

asyncio.run(main())
```

The example's snapshot may be taken before the approval exists; in a real controller wait for events and refresh it. `start` is idempotent for the employee. `send` queues messages in server acceptance order. `stop(employee, turn_id)` stops the specified active answer; read the current `active_turn_id` from the snapshot and do not reuse a stale one. `approve(employee, interrupt_id, False)` rejects that exact request. `set_model` accepts `fast` or `careful` and applies at the next turn. `history` reads newest pages first; pass `next_before_sequence` back until it is `None`. Messages in each page are oldest first. `next_event` reads best-effort live events with a resume token; refresh snapshot and pages on reconnect or gaps. The model stub emits its answer in one text delta. RPC results acknowledge acceptance, not completion. Surface failures and unknown outcomes; do not blindly retry a message after an ambiguous RPC result, because the convenience send method does not supply a stable request ID.

For this service-free demonstration, the two models are deterministic scripted substitutes, not language models. Normal text is echoed. To exercise tools, send `/tool search_flights {"origin":"SFO","destination":"LAX","date":"2027-01-01"}`, `/tool read_travel_policy {}`, `/tool book_flight {"flight":"FIXED-123"}`, or `/tool cancel_booking {"reference":"..."}`. The compaction substitute returns fixed text and therefore does not preserve the meaning of old messages. Replace both model clients with real configured model clients, including a useful summarizer, before relying on travel advice or conversation memory. The smaller supported context window should determine the compaction policy.

## Design and limits

One persistent `TravelAssistant` agent-session Flow per employee owns the message queue, turn state, approval interrupts, tool results, and chunked transcript. Dex's built-in agent loop snapshots model settings per turn, stores pending approval arguments and tool calls, streams live events, and compacts model input independently of the transcript. Both card-changing tools explicitly require approval and use Dex's single-attempt non-idempotent tool policy. The stable call identity is passed as the simulated operation reference. Stop cancels model and waiting steps; a started tool finishes and records its outcome. The fixed functions make no actual booking, charge, or credit.

For a real booking provider, pass the stable reference and reconcile an ambiguous timeout using an authoritative lookup by that reference. A timeout must never be treated as proof of failure or trigger a fresh booking with a different reference. A real cancellation provider similarly needs a stable idempotency key or authoritative reconciliation. Dex's single-attempt policy can record an unknown outcome after a crash; it cannot guarantee a saved result for an external effect whose outcome cannot be recovered.

Full history retention is set to `None`, so compaction does not delete transcript chunks. Dex's active Flow state has a finite server limit (64 MiB by default), so this configuration cannot guarantee unlimited years or arbitrarily many messages. Size the limit for the expected transcript before starting sessions, monitor it, and design a durable external transcript archive with replay-safe export before deploying at larger scale. Compaction limits model input; it does not eliminate this storage limit. The server's retained Flow history window is distinct from these transcript records. The local dev stack's data location and durability must be configured for the desired persistence.

The controller is a trusted application boundary, not an authentication system. Its caller must authenticate the employee and derive the employee ID from the authenticated identity, never from a client-supplied identity. Bind approvals to that same identity and display the exact stored arguments. Protect all state and event reads in the same way. Concurrent sends are ordered by Dex acceptance; a front end needing a specific order must serialize submissions. Existing Flow type and SDK versions must remain compatible with open sessions.

Verification: registered the Flow with the pinned released packages and ran a local Dex server journey from start through approval, simulated booking, and paged history. `dexcli visualize travel.py` cannot analyze the library-constructed Flow: it reports `flow_not_found`; the session graph is provided by Dex Agents rather than locally declared Step classes. The demo has not been validated for crash recovery, long-session capacity, or real provider behavior.
