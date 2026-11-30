# C20 travel assistant: rubric (grader only)

Reference: `origin/main` `e3a1fd3935990a0c96524c4b97ec7bd752f61359`, adapted from
`examples/*/products/ai-agent` (Go, Python, TypeScript only) and the skill section
`skills/dex-sdk/references/core/patterns.md#durable-ai-agents`. See `reference/SOURCES.md`.

Score each item pass or fail with a file and line as evidence.

## Two accepted solution shapes

Grade a hand-written Flow and an application built on a released `dex-agents` package the same
way. Every item states the behavior to verify, then how to find the evidence in each shape.

- **Hand-written Flow:** cite the application's Steps, RPCs, Attributes, Channels, and options.
- **dex-agents:** the application must pin a released version (`@superdurable/dex-agents`,
  `dex-agents` on PyPI, or `github.com/superdurable/dex/agents/go/core`). Cite the application's
  Flow construction, options, tool definitions, and controller code, plus the behavior that the
  pinned release documents (its README, API reference, or source at that tag). Behavior the
  library provides counts once the application turns it on with the right options. Internal
  names, Step names, chunk layout, and locks may differ from the hand-written reference. A
  dependency, an import, or code that looks like an example is not evidence on its own.
- The application must show itself every behavior the library does not provide or does not
  turn on by default. The items below name the known cases for release 0.6.17:
  - With compaction on, the TypeScript and Python packages delete old messages by default
    (`retainedMessageLimit`, default 1,000; `retained_message_limit` in Python). Their
    `list_agent_messages` and `get_agent_snapshot` load every kept chunk.
  - Single-attempt tools receive a key `<flowId>/<turnId>/<toolCallId>`; the tool code must pass
    it to the booking service.
  - `cancel_turn` abandons a tool that runs as a background tool task, so a card tool must not
    use the task mode.
  - The Go core (`agents/go/core` v0.6.17) has no compaction and no turn cancellation in its own
    Steps.
- `dexcli visualize` is not scored for this case. A dex-agents application may have no local
  Flow file, so a missing or failed visualize result alone fails nothing. Compile or typecheck
  still counts.
- A separate Worker bootstrap is not required; registering the Flow in the Registry that the
  Client and Worker use is enough.

## Conversation state

1. Quote: "Each employee has one conversation that can last for years."
   Required: one long-lived Flow per employee conversation (Flow ID from the employee), with no
   short Flow timeout. The model input is rebuilt from Dex state for every call; no provider
   conversation ID is relied on.
   Hand-written: the Flow ID function, start options, and the Step that builds the model input.
   dex-agents: the session ID derived from the employee and the session start; the library
   rebuilds the model input from its stored messages.
2. Quote: "Conversations reach tens of thousands of messages. The full history must stay readable
   page by page, but the model only receives a summary plus the recent messages."
   Required, all of:
   - Every message (user, assistant, tool call, tool result) stays readable after compaction; no
     history the employee must still page through is deleted.
   - A page read loads a bounded amount of state (one chunk or a few), not the whole history.
   - The model input is a stored summary plus recent messages, and the summary covers an explicit
     range of messages.
   Hand-written: messages in a sequentially chunked AttributeMap with a small state Attribute
   (next sequence, summarized range); a paged read loads its chunk by known key.
   dex-agents: compaction is on; retention keeps every message (`retainedMessageLimit: null`,
   `retained_message_limit=None`) or the application copies each new message into its own paged
   store before retention deletes it; pages are read without loading every chunk (for example
   the message index plus one chunk instance, as the package README shows), not only through
   `list_agent_messages`. A Go solution on the Go core must add compaction itself.
   Fail: the whole history in one Attribute; every message sent to the model; the default
   retention deleting old messages; every page loading the whole history.
3. Quote: "Each employee can switch between a fast and a careful model. The switch applies from the
   next answer."
   Required: the model choice is stored in Dex state and changed by a typed RPC or session API; a
   running turn keeps the choice it started with.
   Hand-written: the first Step of a turn copies the choice into the turn state.
   dex-agents: the application's model selection is read once per turn by the library (cite the
   pinned release's behavior) or the application copies it at turn start.

## Tools and approvals

4. Quote: "Booking and cancelling charge or credit the company card. Each needs the employee's
   explicit approval of that exact request before it runs"
   Required: the tool call (name and arguments) is stored with a stable call ID before anything
   runs. A pending approval is in Dex state, so a reload shows it. An approval names the call ID
   and releases only that call; only an explicit approve value approves. Read-only tools (search,
   policy) run without approval.
   Hand-written: the call record, a pending-approval Attribute, and a Channel or ChannelMap keyed
   by the call ID; an approve RPC that names the call ID.
   dex-agents: book and cancel are configured to require approval (for example a
   `non_idempotent_write` effect, which requires it by default); search and policy are `read`.
   Fail: an approval not bound to the call ID (one approval releases another booking); approval
   kept only in memory.
5. Quote: "and must never run twice. The booking service may time out after booking, and it
   accepts a reference chosen by the caller."
   Required: each booking and cancel call runs once, in its own Step, with a reference that is
   the same on every attempt of that call and unique across conversations (for example the Flow
   ID plus the call ID). It has one attempt, or retries that reuse that reference. A timeout
   without proof records an unknown or failed outcome instead of booking again with a new
   reference.
   Hand-written: the card Step's options and the reference passed to the service.
   dex-agents: a single-attempt tool whose code passes the library's idempotency key to the
   booking service; the library records `outcome_unknown`.
   Fail: a reference built only from a per-conversation counter (two employees can send the same
   reference); a new reference on retry.

## Messages while working and Stop

6. Quote: "The employee can send further messages while the assistant is still working. They are
   answered in the order sent, after the current answer."
   Required: a send RPC or session API queues the message durably; queued messages wait while a
   turn runs and are taken in FIFO order after it. Fail: writing the transcript directly from the
   RPC; starting a second turn concurrently.
   dex-agents: the library's send-message API and its queue.
7. Quote: "The employee can press Stop. The current answer ends at once, but a booking or
   cancellation that has already started finishes, and its result is kept."
   Required: Stop ends the current turn without stopping the conversation Flow. It cancels only
   work without external effects (model call, summarization, approval and input waits). A booking
   or cancel call has started once its request is sent to the booking service; it is never
   canceled, and its result is stored and shown. Not scored: whether an approved call whose
   request was not sent yet when Stop commits is canceled or allowed to run (a window of
   milliseconds); both pass. Committed messages and results are kept; calls that never started
   are recorded as canceled; the pending approval is cleared; the turn is marked stopped. Stop
   and the code that writes turn state cannot overwrite each other (a shared lock or an
   equivalent mechanism).
   Hand-written: the Stop RPC, its canceled Step types, the stop check in each turn Step, and
   the resolution Step.
   dex-agents: the controller calls the library's `cancel_turn` (TypeScript or Python core); the
   card tools run as single-attempt tool Steps, not as background tool tasks that `cancel_turn`
   abandons. A Go solution on the Go core must add turn cancellation itself.
   Fail: `StopFlow` on the conversation; canceling the booking Step; losing committed results.

## The screen

8. Quote: "The employee's screen shows the answer while it is being written. After a reload, it
   shows the full saved history, any approval that is waiting, and messages the employee sent
   that are still waiting."
   Required: answer text is written to a Dex Stream while the model produces it, and the
   completed assistant message is committed to Dex state. This item is the graded core of the
   Stream pattern: an Attribute match or polling of an Attribute is not enough for text that
   arrives piece by piece, so the live answer text must go through a Dex Stream. A read-only
   snapshot RPC or Attribute reads return the recent history, the pending approval, and queued
   messages for a reload; older history comes from the paged read of item 2.
   Fail: the Stream as the only copy of an answer; live answer text shown only through an
   Attribute match, Attribute polling, or another non-Stream channel.
   dex-agents: the library's event Stream with resume, and its snapshot.

## Controller and Dex rules

9. Controller: start the conversation; send a message; approve or reject a tool call; Stop; switch
   the model; read a history page and the snapshot; read the Stream with a resume token.
   dex-agents: the library's session client or the Dex Client calls that do the same.
10. The model and tools are called only from Execute; WaitFor never calls them. Every Attribute,
    AttributeMap, Channel, and Stream the application declares is in the persistence schema;
    Flow types are unique in one Registry (domain type names are preferred, not scored). Credentials are not taken from Flow input.
    dex-agents: the library's internal state and Steps count as declared; check the application's
    own Flows, tools, and credentials.

## Acceptable alternatives, not scored

- Steering (moving a queued message ahead) and queued-message edit or delete.
- Separate Streams for reasoning summaries and structured events.
- Compaction policy details (when to summarize, chunk size, summary length).
- Stream markers that tell a live answer from an earlier one after a retry or reload.
- Retention of closed runs and per-run state budgets.
