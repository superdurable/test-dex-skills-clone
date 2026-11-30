# Auction implementation notes

This workspace does not yet contain a complete auction application. The pinned
`@superdurable/dex` package is the released TypeScript SDK 1.45.16. Its
supported Node lines are 22 and 24; the available Node is 26.

## Requirements and unresolved design

One flow should own each lot, with the lot ID as its stable flow ID. A valid
bid needs an unambiguous durable acceptance point, an ordered sequence, and
retention of up to 2,000 recent bids in bounded chunks. Closing and the
30-day inactivity timer must be serialized with that acceptance point.

A straightforward Channel-based inbound loop is insufficient: the SDK's
`references/core/patterns.md` documents a close-time window in which an RPC
can successfully publish while a Flow is closing but no consumer handles the
message. A publish response alone therefore cannot be treated as acceptance.
The same document recommends a stable business ID and acknowledgement from
the consumer, but a complete solution still needs a bounded, durable
acknowledgement scheme and a definite outcome when the flow closes or a
response is lost. The seller close and inactivity close must also be ordered
against admission, and valid callers must retry lock conflicts without being
reported as rejected. These cases need to be resolved and exercised against a
real Dex Server before this can be represented as a working solution.

No real external service is needed for this auction. The controller should
expose start, bid, seller close, status, and newest-first pagination, using the
same registered Flow instance as the Worker. Amounts should be represented as
integer cents, and an empty or whitespace-only bidder rejected. These are
proposed assumptions, not implemented behavior.
