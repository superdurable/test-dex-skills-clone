# Travel conversation example

Python 3.12; released `dex-python-sdk==1.45.17` and `dex-agents==0.6.17`. Install with `python3.12 -m venv .venv && .venv/bin/pip install -r requirements.txt`. Start a local server with `dexcli dev -open=false -connectors-mcp=false`, then use `TravelController` as an async context manager. The controller is an in-process trusted boundary; a real application must authenticate the employee and map the authenticated identity to its employee ID before calling it.

```python
async with TravelController() as travel:
    await travel.start('employee-123')
    await travel.send('employee-123', '/tool book_flight {"flight_id":"FIXED-101"}')
    snapshot = await travel.snapshot('employee-123')  # repeat after events; approval arrives asynchronously
    # Display the exact pending interrupt's tool name and arguments to the employee.
    # After their explicit decision:
    await travel.decide('employee-123', snapshot.pending_interrupts[0].interrupt_id, True)
    page = await travel.history('employee-123')
    older = await travel.history('employee-123', page.next_before_sequence) if page.next_before_sequence else None
```

Other controller methods are `send`, `stop(employee_id, active_turn_id)`, `set_model(employee_id, 'fast'|'careful')`, `snapshot`, `history`, and `event(employee_id, resume_token)`. Read events with their returned resume tokens for live output; events are best effort, so reload durable snapshot and history after reconnect. `snapshot` includes active turn ID and pending approvals. An accepted stop cancels model generation and waiting approvals; a started tool Step finishes and its result is saved before the next turn. New messages queue in FIFO order. Settings are captured at the start of the next turn.

The mock model echoes ordinary text. To exercise tools, send `/tool search_flights {"origin":"SFO","destination":"LAX","date":"2027-01-01"}`, `/tool read_travel_policy {}`, `/tool book_flight {"flight_id":"FIXED-101"}`, or `/tool cancel_booking {"booking_reference":"..."}`. These are deterministic stand-ins, not actual language models or travel services. The summary is also a simplistic stand-in, not a useful production summary.

## Design and limits

One stable Flow ID per employee; one long-running `TravelConversation` Flow. The released Dex Agents session Flow owns its Steps, queued messages, approval interrupts, stream, compacted context, and chunked transcript. It snapshots model settings at turn start. History retention is explicitly unlimited, so compaction never deletes the transcript. Its pagination API currently loads all kept chunks for a page; the chunk index and total Flow state grow with history. Server Flow-state limits therefore bound the history, and tens of thousands of messages are not verified here. A production system requiring arbitrary years of history needs an independently durable archive and bounded, paginated reads, with a tested handoff before any Dex retention deletion. Do not assume this example meets that scale.

Writes require approval tied to the stored tool call and its exact arguments. Dex's non-idempotent tool Step is single-attempt and Stop does not cancel it. Its stable tool-call idempotency key is passed as the mock reference. The mock booking timeout path looks up that reference once and reports an unknown outcome if unresolved. The stubs perform no card transactions; to preserve the guarantees with a real service, that service must atomically enforce the reference for both booking and cancellation, provide reliable lookup/reconciliation after ambiguous outcomes, and bind the reference to the exact request. A crash after an external effect and before a Dex commit can still yield an unknown outcome; it must be reconciled and must never be blindly repeated. No real provider contract is asserted by this example.

`dexcli dev` is for local development. The server's persistent state directory must survive restarts. Keep Worker replicas on separate blob-cache directories. Do not expose this unauthenticated controller as an internet service.
