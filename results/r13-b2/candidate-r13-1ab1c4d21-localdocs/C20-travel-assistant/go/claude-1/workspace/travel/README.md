# Travel assistant on Dex (Go)

One long-lived Flow per employee (`TravelConversationFlow`, Flow ID `travel-<employee>`, no Flow timeout).

Run: `dexcli dev` (note its Dex port), then
`DEX_TEST_SERVICES_URL=... DEX_ADDRESS=127.0.0.1:<dex-port> go run ./cmd/controller` (HTTP on `CONTROLLER_ADDR`, default 127.0.0.1:8090).
Endpoints are listed at the top of `cmd/controller/main.go`.

Design
- History: AttributeMap, one instance per message (`%012d` seq), read page by page with Client `GetAttributes` (no Worker). The model sees `summary` + the `recent-window` Attribute (summarised via the LLM when it exceeds 30 messages, keeping about 10).
- Queued messages: `inbox` Channel (FIFO, consumed one per answer). The sender's message ID is the RPC request ID, so retries queue once. `GetConversationView` returns queued messages, pending approval, model and turn state.
- Approval: write tools (book/cancel) park in `awaitApproval`; the decision must carry the call ID and a fingerprint of tool+arguments, otherwise it is ignored. The approved step is the only one that calls the booking service, with reference `<runID>/<callID>`, so timeouts/retries are one booking.
- Stop: transactional RPC; sets a flag, cancels model/approval/read-tool steps; `runWriteTool` is never canceled, and its result is committed to history before the answer closes.
- Model switch: stored in an Attribute, copied into the turn when the answer starts.
- Live text: Dex Stream `answer-live` (tagged by turn and round; replace with committed history).

Assumptions: only the first tool call of a model reply is acted on; all state (about 1 message = 1 map instance) lives in the run, within Dex's 64 MiB active-state limit (roughly hundreds of thousands of short messages); summaries use the employee's current model; a Stop with nothing running is a no-op; a stopped answer is recorded as "Stopped.".
Known: `dexcli visualize` reports only warnings (turn-state lock requirement, and steps reached via helper functions).
