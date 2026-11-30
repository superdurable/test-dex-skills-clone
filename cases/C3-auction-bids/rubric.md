# C3 auction bids: rubric (grader only)

Reference: `origin/main` `06defb7614a3077912885de13c0c022e95102f9c` (sources unchanged at
`e3a1fd393`). No language has a runnable inbound-event-loop example. The reference composes
the inactiveness tracker and the sequentially chunked AttributeMap examples, shaped by
`docs/content/design-patterns/inbound-event-loop.mdx` and the retention rule of Dex issue
#2184 (not yet on main). See `reference/SOURCES.md`.

Score each item pass or fail with a file and line as evidence. Objective checks are compile
or typecheck plus `dexcli visualize`; verify the controller by reading its client calls.

## Process

1. Quote: "A bid without a bidder or with an amount that is not positive is invalid. An invalid
   bid is refused right away and the bidder is told why."
   Required: the bid RPC validates bidder and amount and returns an error or a rejection result
   to the caller before anything is queued.
2. Quote: "Many bidders can bid on the same lot at the same moment. A valid bid must never be
   refused because someone else was bidding at the same time."
   Pass: the bid RPC publishes to a Channel, or appends under a lock, and every refusal
   caused by other bidders (lock conflict, expired lock wait, full lock queue) is retried
   until the bid is admitted, without admitting it twice. Fail: a locked bid RPC whose
   conflict reaches the bidder; a bounded retry that ends in a refusal. A Channel design
   that does not retry a full Channel (limits.maxChannelMessages, default 1000) passes;
   note it in the grader notes.
   Changed 2026-11-29: require retry of bid lock refusals and allow full-Channel refusals as a grader note. C3 scores from earlier rounds are not comparable on item 2.
3. Quote: "Every accepted bid is recorded in the order it was accepted, and an accepted bid must
   never be lost."
   Required: one waiting Step is the only consumer of the bid Channel and the only writer of the
   bid history. It appends consumed bids in Channel order and moves back to itself. A bid that
   arrives while Execute runs stays queued for the next execution. With direct locked updates,
   pass if each accepted bid is appended in admission order in the same commit. Score a
   contention refusal only in item 2. Judge reordered records and loss during ordinary
   bidding here. See item 5 for queued bids at close.
   Changed 2026-11-29: accept ordered atomic locked appends and score close races in item 5. C3 scores from earlier rounds are not comparable on item 3.
4. Quote: "The seller can end the auction with a closing note." and "Once a lot ends, it takes
   no more bids and its process is finished."
   Required: an end RPC that publishes the note to a separate Channel (or otherwise reaches the
   waiting Step), and a Step that ends the run with the closing note recorded. The unsold end
   also ends the run. A bid after the end is refused; a refusal that comes from the closed run
   (for example a not-found RPC error the controller turns into "the lot has ended") passes.
   Fail: an end RPC that only writes the status, so no Step learns of the end; a run left open
   after either end.
   Changed 2026-11-29: the prompt now states that an ended lot's process is finished. C3 scores from earlier rounds are not comparable on item 4.
5. Quote: "Bids accepted before the end still count."
   Required: every bid admitted before the seller close is recorded. In the reference, the bid
   Condition comes before the end Condition, and `ForceCompleteIfChannelsEmpty` on the bid
   Channel returns to the drain when a bid arrives during close. Other ways to close admission
   and drain all accepted bids pass. Direct writes pass when closing and admission serialize
   and each bid is already recorded when accepted. A snapshot check followed by an unconditional
   seller close can drop a bid accepted between them.
   An inactivity close that ends with plain `gracefulComplete` while accepted bids are queued:
   note, not scored.
   Changed 2026-11-29: accept equivalent seller-close drains and note queued bids on a plain inactivity close. C3 scores from earlier rounds are not comparable on item 5.
6. Quote: "If nobody bids for 30 days, the lot ends on its own as unsold. Every new bid restarts
   the 30 days."
   Required: the waiting Step's WaitFor is `AnyOf(bids, endRequests, Timer(30 days))`. Each loop
   back to the same Step registers a new Timer. `HasTimerFired` leads to the unsold end.
   Fail: a clock comparison that decides the unsold end instead of `HasTimerFired`, a Timer
   duration from a stored timestamp that can move the 30-day deadline, a fixed deadline from
   the start, or an external scheduler.
   Fail item 6 only when a bid that was already recorded did not restart the 30 days.
   A bid that arrives while the inactivity close runs is scored in item 5 only.
   Changed 2026-11-29: keep the original Timer criterion and score an inactivity-close arrival in item 5. C3 scores from earlier rounds are not comparable on item 6.
7. Quote: "A lot can stay open for years and collect hundreds of thousands of bids."
   Required: bids are not kept in one ever-growing Attribute value. They are stored in fixed-size
   chunks of an AttributeMap (or an equivalent partitioned layout), and the append loads and
   writes only the current chunk. A single Attribute holding a rolling window of 2,000 bids fails
   this item (the whole window is rewritten on every bid), though it can still pass item 8.
8. Quote: "Only the most recent 2,000 bids need to be kept; older ones may be dropped."
   Required: a retention rule bounds the total: when a chunk is archived, the oldest whole chunks
   past 2,000 bids are deleted from the map, and a state field tracks the oldest kept chunk.
   Fail: chunking with no deletion (the total still grows forever).
9. Quote: "People read a lot's bids newest first, 50 bids per page, and can page back to older
   bids." Required: a read path that returns one page newest first with a token for the next
   older page, reading only the chunks it needs: a read-only RPC over the map, or a Client
   AttributeMap read. A page token for a dropped chunk returns an empty page or a clear error.
10. Quote: "They can also see whether the lot is open or ended, and how it ended."
    Required: a status Attribute (open, ended by the seller, unsold) or the run status plus its
    completion output carrying how it ended. Fail a status that reads unsold while the lot
    returned to normal bidding. A status that reads ended by the seller while remaining bids
    drain passes.
    Changed 2026-11-29: fail a false unsold status and allow seller-ended status during the drain. C3 scores from earlier rounds are not comparable on item 10.

## Controller (client API, read the code)

11. Start: one Client start call per lot, with a Flow ID derived from the lot, so a second start
    for the same lot does not open a second auction (already-started handled).
12. Bid and end: Client RPC calls for the bid and end RPCs on that Flow ID. The controller shows
    the refusal from item 1 to the caller.
13. Read: the page read and the status read use the Client (read-only RPC, Attribute or
    AttributeMap read, or describe for run status). Not from a local copy.

## Dex rules

14. Bounded state: the total Flow state stays bounded by the retention window (item 8); the
    current chunk and the state field are small.
15. Determinism: no WaitFor mutates or polls an external system (a single read-only,
    idempotent call is allowed); sequence numbers come from Flow state, not
    from the clock or randomness.
16. Every Attribute, AttributeMap, and Channel used by the solution is declared in the
    persistence schema.
    Changed 2026-11-29: require declarations for the persistent resources the solution uses. C3 scores from earlier rounds are not comparable on item 16.

## Acceptable alternatives, not scored

- Taking one bid per execution (`ForOne`) instead of all queued bids (`AtLeast(1)`).
- A "current" chunk instance (reference) or chunks keyed only by sequence number.
- Tracking the highest bid in an Attribute written by the waiting Step.
- A separate read-only RPC for status instead of an Attribute read.
- A summary of dropped chunks (allowed by #2184, not required by the prompt).
