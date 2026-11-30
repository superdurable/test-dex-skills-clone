# Travel assistant (Dex, TypeScript)

One long-lived `TravelAssistantFlow` per employee (Flow ID `travel-<employee>`).

    npm install && npm run build
    DEX_FLOW_SERVICE_ADDRESS=127.0.0.1:8801 DEX_TEST_SERVICES_URL=... PORT=3000 npm start

`src/main.ts` runs the Worker plus the minimal HTTP controller (endpoints listed in its header comment):
start, send message, Stop, approve/deny, switch model, read state, page history, read the live answer stream.

Design notes
- Full history: one AttributeMap instance per message (`messages`, key = zero-padded sequence), never deleted; paged by sequence.
  The model gets `meta.summary` + the `recent` window; the `Compact` step folds older messages into the summary between answers.
- Queue: `inbox` Channel (FIFO); the single answer loop consumes one message per answer. Queued messages are read by RPC.
- Approval: booking/cancel never run without `decideApproval` for that exact call ID; the first decision wins.
  The service reference is `<flowId>:<callId>`, so retries/timeouts never book twice.
- Stop: cancels the model call / approval wait / read tool; an approved booking or cancellation (`ExecuteMutation`) is not cancelled and its result is recorded.
- Model choice is copied into the answer when it starts, so a switch applies from the next answer.
