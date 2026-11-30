# C3 reference sources

Commit read: `origin/main` `06defb7614a3077912885de13c0c022e95102f9c` (2026-11-23).
No language on main has an inbound-event-loop example. The shape comes from
`docs/content/design-patterns/inbound-event-loop.mdx`; the code is composed from two pattern
examples in each language. The retention rule comes from Dex issue #2184 (open; main's
chunked example never deletes a chunk).

## TypeScript

- `examples/typescript/src/patterns/inactiveness-tracker-timer/inactiveness-tracker-flow.ts` and `controller.ts`
- `examples/typescript/src/patterns/sequentially-chunked-attribute-map/chunked-subscriber-flow.ts` and `controller.ts`

## Python

- `examples/python/dex_examples/patterns/inactiveness-tracker-timer/inactiveness_tracker_flow.py` and `controller.py`
- `examples/python/dex_examples/patterns/sequentially-chunked-attribute-map/chunked_subscriber_flow.py` and `controller.py`

## Rust

- `examples/rust/src/patterns/inactiveness_tracker/flow.rs` and `controller.rs`
- `examples/rust/src/patterns/sequentially_chunked_attribute_map/flow.rs` and `controller.rs`
- Rust has every API the composed reference needs, so no swap is needed:
  `AttributeMap::delete` (`sdk-rust/crates/dex-sdk/src/attribute.rs`), `Channel::at_least`
  (`channel.rs`), `StepDecision::force_complete_if_channels_empty` (`step.rs`), and Step
  Attribute locks and AttributeMap loads (`step_options.rs`, `execute_lock`, `AttributeMapLoad`).
  The Rust chunked example is RPC-only; the Step-side append is new code.

## Adaptations (all languages)

1. Flow `AuctionLotFlow`, started once per lot (Flow ID `auction-lot-<lotId>`).
2. Channels: `bids` (declared first) and `endRequests`. `recordActivity` becomes
   `placeBid(bidder, amountUsd)`: validate, then publish; no lock. Add `endAuction(note)`:
   publish.
3. The tracker Step becomes `AwaitBids`: WaitFor
   `AnyOf(bids.AtLeast(1), endRequests.ForOne(), Timer(30 days))`. Execute: timer ->
   `EndUnsold`; bids -> append, then `goTo(AwaitBids)`; else -> `EndBySeller`.
4. Move the chunk append from the RPC (`RegisterSubscriber` in the example) into
   `AwaitBids.execute`, which loads only the `current` chunk instance, as the inbound-event-loop
   rules require (the Step is the only writer, so it needs no lock). A first Step `OpenLot`
   writes the initial state and empty `current` chunk.
5. Retention (not in the example): when `current` holds 50 bids, it is copied to the key of its
   chunk index (20-digit, zero-padded) and the chunk 40 indexes older is deleted, so the map
   keeps the newest 2,000 bids plus the current chunk. `lot-state` holds `nextSequence`,
   `currentChunkIndex`, and `oldestKeptChunk`.
6. `GetSubscriberPage` becomes a Client read in the controller: one `getAttributes` call reads
   `lot-state` and the requested chunk instance, newest first; a dropped chunk reads as an empty
   page. An RPC that loads the requested map instance (for example the TypeScript RPC option
   `loadAttributeMapInstances`, verified in 1.45.16) is an equally valid way to read one page.
7. `EndBySeller` completes with `ForceCompleteIfChannelsEmpty` on `bids`, falling back to
   `AwaitBids` with the seller's note. `EndUnsold` checks both Channels and falls back to a
   normal bidding wait. The controller reads the run status and, after completion, its output.
   A failed conditional close therefore still appears open.
8. Controller: start, bid, end, read a page, read status. Drop the example's shared-server
   routing and fixed Flow ID.

## Stage B

Written 2026-11-23 against released packages, versions read from the registries:

| Language | Package | Version | Registry check |
| --- | --- | --- | --- |
| TypeScript | `@superdurable/dex` | 1.45.16 | `npm view @superdurable/dex version` |
| TypeScript | `typescript`, `@types/node` (dev) | 5.9.3, 24.19.2 | `npm view` |
| Python | `dex-python-sdk` | 1.45.17 | PyPI JSON |
| Rust | `dex-sdk` | =1.45.7 | crates.io API |
| Rust | `serde` (derive) | 1.0.229 | crates.io API |

| Language | Directory | Compile or typecheck | `dexcli visualize` (v1.47.20, schema 2.0) |
| --- | --- | --- | --- |
| TypeScript | `reference/ts/` | pass: `npx tsc -p tsconfig.json --noEmit` | pass on `src/auction-lot-flow.ts`: valid, no diagnostics |
| Python | `reference/python/` | pass: import, `Registry([flow])`, `python -m compileall` | pass on `auction_lots/auction_lot_flow.py`: valid, no diagnostics |
| Rust | `reference/rust/` | pass: `cargo check`, no warnings | visualize pending dexcli release |

Every reference was also run through `harness/objective-checks.sh <dir> <lang>`.

Design notes:

- Bids per execution: `AtLeast(1)` takes every queued bid; a full `current` chunk is archived
  inside the same loop, so one execution can archive several chunks.
- The retention window keeps 40 archived chunks (2,000 bids) plus `current`.
- If a burst fills the bid Channel, the controller retries the rejected publication with backoff.
  A failed capacity check commits no publication. Other transport errors propagate.
  The reference controllers match `limits.maxChannelMessages` in the error detail as a
  reference-only shortcut. The SDK docs advise against matching human-readable error detail.
- Drain on seller close: `EndBySeller` returns `ForceCompleteIfChannelsEmpty` on `bids`; the fallback
  returns to `AwaitBids` with the end note, which records the remaining bids and ends again.
