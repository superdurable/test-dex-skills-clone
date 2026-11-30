# Climbing gym directory and check-in log (Dex, TypeScript)

- `src/gym-flow.ts` – `GymFlow`, one root Flow per gym (`gym.<id>`). Opens/closes the gym's other Flows as a whole.
- `src/member-shard-flow.ts` – `MemberShardFlow`, 16 hash shards per gym; one AttributeMap instance per member (lookup/update load and lock only that member).
- `src/check-in-log-flow.ts` – `CheckInLogFlow`, log segments; lock-free publish RPC, one applier Step writes 100-entry chunks.
- `src/controller.ts` – `GymController`: starts the app and exposes every action/read. `src/demo.ts` is an end-to-end check.

Run: `DEX_FLOW_SERVICE_ADDRESS=127.0.0.1:<port> npm run demo` (set `GYM_SEGMENT_CAPACITY=120` to exercise segment rollover).
