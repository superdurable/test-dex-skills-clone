# Gym directory & check-in log (Dex, TypeScript)

- `src/gym-flow.ts` – `GymFlow`: one Flow per gym (`gym-<id>`), open from `joinChain` until `leaveChain`.
  - Members: hash-partitioned AttributeMap (4096 partitions, FNV-1a of the canonical card number: whitespace removed, upper case). Each call locks and loads only its partition, so different members rarely collide; a conflicting call is retried by the controller a bounded number of times, then surfaced as `RpcLockConflictError` ("try again").
  - Check-ins: RPC validates and queues to a Channel; one Step is the only log writer (no lock contention) into a sequentially chunked AttributeMap (100 per chunk). A page is a chunk, newest first; archived pages never change, only the newest page grows as check-ins arrive.
  - Leaving: queued check-ins are logged, then the Flow completes and the whole gym closes. The controller reports `gymClosed` afterwards.
- `src/controller.ts` – `GymController`: start, every user action, state reads. The clock is injected (fixed in `main.ts`); no external services are used.
- `src/main.ts` – demo run; `src/concurrency-check.ts` – concurrent registers/updates.

Run: `dexcli dev`, then `DEX_FLOW_SERVICE_ADDRESS=<printed address> npm start`. Check graph: `dexcli visualize -json -open=false -out - src/gym-flow.ts` (needs TypeScript 5.x installed).
