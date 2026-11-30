# C12 reference sources

Commit read: `origin/main` `e3a1fd3935990a0c96524c4b97ec7bd752f61359` (2026-11-24).

## Sources per language

| Language | Directory (hash partitions) | Check-in log (chunks) |
| --- | --- | --- |
| TypeScript | `examples/typescript/src/patterns/hash-partitioned-attribute-map/customer-directory-flow.ts`, `controller.ts` | `examples/typescript/src/patterns/sequentially-chunked-attribute-map/chunked-subscriber-flow.ts`, `controller.ts` |
| Python | `examples/python/dex_examples/patterns/hash-partitioned-attribute-map/customer_directory_flow.py`, `controller.py` | `examples/python/dex_examples/patterns/sequentially-chunked-attribute-map/chunked_subscriber_flow.py`, `controller.py` |
| Go | `examples/go/patterns/hash-partitioned-attribute-map/workflow.go`, `controller.go` | `examples/go/patterns/sequentially-chunked-attribute-map/workflow.go`, `controller.go` |

Pages: `hash-partitioned-attribute-map.mdx`, `attribute-map-partitioning.mdx`,
`sequentially-chunked-attribute-map.mdx` (covered in batch 1 by C3; reused here).

## Intended design

`ClimbingGymFlow` (Flow ID `gym-<gymId>`, RPC-only, no timeout):

- `MembersByCardPartition` AttributeMap: instance = FNV-1a 32 of the canonical card number
  modulo 1,000; value = dictionary canonical card -> member record.
- RPC `upsertMember(member)`: canonicalize, compute the partition, lock that instance, read,
  update one entry, write. `getMemberByCard(card)`: load one instance without a lock.
- `CheckInLogState` Attribute + `CheckInChunks` AttributeMap (`current` + archived instances
  named by the zero-padded first sequence, 100 entries each). RPC `recordCheckIn` locks the
  state and `current`, appends, archives at 100. RPC `getCheckInPage(token)` loads one instance.
- RPC `closeGym` completes the Flow (or the controller stops it).

## Business fact -> design element

| Prompt fact | Element |
| --- | --- |
| Directory and log belong to a gym, closed as a whole | One Flow per gym |
| Lookup or update must not load the whole directory | Hash-partitioned AttributeMap, one instance loaded |
| Card number in any case and spacing | Canonicalization before hashing |
| Different members at the same moment do not block | Per-partition lock |
| Same member at the same moment, may be told to retry | Lock conflict on the same partition |
| Check-ins appended, paged newest first, stable pages | Sequentially chunked AttributeMap with page tokens |

## Hard to force

One Flow per member is a valid Dex design in general. The prompt rules it out through the gym
ownership fact (opened and closed as a whole, no member outside a gym); the rubric names that
fact when it fails the alternative.

## Stage B

Written 2026-11-24. Examples read at `origin/main` `2746c902af3f39e91f3315ca9e8b1176aff00834`;
the source paths above are unchanged there. Package versions read from the registries:

| Language | Package | Version | Registry check |
| --- | --- | --- | --- |
| TypeScript | `@superdurable/dex` | 1.45.16 | `npm view @superdurable/dex version` |
| TypeScript | `typescript`, `@types/node` (dev) | 5.9.3, 24.19.2 | `npm view` |
| Python | `dex-python-sdk` | 1.45.17 | PyPI JSON |
| Go | `github.com/superdurable/dex/sdk-go` | v1.45.16 | `go list -m -versions` |
| Go | `github.com/superdurable/dex/blob-cache-go` | v0.1.2 | `go list -m -versions` |

`harness/objective-checks.sh <dir> <lang>` with dexcli 1.48.0 (schema 2.0):

| Language | Directory | Compile | Visualize |
| --- | --- | --- | --- |
| TypeScript | `reference/ts/` | pass (`tsc --noEmit`) | pass on `src/climbing-gym-flow.ts`, no diagnostics |
| Python | `reference/python/` | pass (import, `compileall`) | pass on `climbing_gym/climbing_gym_flow.py`, no diagnostics |
| Go | `reference/go/` | pass (`go build`, `go vet`) | pass on `workflow.go`, no diagnostics |

Design notes (judgment calls):

- The Flow has no Steps; all writes are RPCs, as in both examples. Closing the gym is Client
  `StopFlow` with the graceful-complete stop type, so the run ends `COMPLETED`, not canceled.
- Two member RPCs: `UpsertMember` (register or replace a whole record) and `UpdateMember` (apply
  only the changed fields under the partition lock). A field-level change keeps both concurrent
  edits of one member: the loser of the lock gets a lock conflict, retries, and applies its own
  fields on top of the winner's. The controller retries a lock conflict up to 3 times, then
  raises a "try again" error.
- Canonical card number: remove every ASCII whitespace character and upper-case ASCII letters
  (a superset of trim; card numbers never contain spaces). FNV-1a 32 modulo 1,000, instance
  `partition-NNN`, identical in all three languages.
- The check-in time comes from the front desk in the RPC input; the Flow never reads the clock.
  A check-in is not validated against the directory (an acceptable alternative in the rubric).
- Go: the FDG 2.0 analyzer needs `GetDexSummary` and `GetDexDisplay`; both return empty maps.
- Opening a gym passes the stable request ID `open-gym-<gymId>` with ignore-already-started, so a
  retried open returns the run it started. Without the request ID the ignore option has no effect.
- A selected AttributeMap instance that was never written reads as unset: Python returns `None`
  (not `KeyError`), TypeScript `undefined`, Go an `AttributeNotFoundError`. Every RPC handles that
  case; an instance the call did not load still raises the SDK's not-loaded error.

Registration and handler check (2026-11-24, after the review fix of the Python unset-instance
case). The objective checks only compile and visualize, so each language also constructed its
Registry without a Dex server:

- Python: `Registry([ClimbingGymFlow()])` and the controller import. Then each RPC was called
  through a fake RPC `InvocationContext` (internals of `dex-python-sdk` 1.45.17): register on a
  never-written partition, update and look up on an empty partition (not found), update and look
  up after register, look up without the load option (not-loaded error kept), and a missing
  archived chunk (not found). All pass; before the fix the first case raised `AttributeError`.
- Go: a temporary test outside the reference ran `dex.NewRegistry` with `NewClimbingGymFlow()`.
- TypeScript: `tsc` to a temporary directory, then `new Registry([...])` on the exported Flow
  and an import of `controller.js` under Node.

Objective checks after the fix: TypeScript, Python, and Go each compile pass and visualize pass,
no diagnostics.
