# Gym directory and check-in log (Dex, TypeScript)

- `src/gym-flow.ts` – `GymFlow`: one Flow per gym (Flow ID `gym-<id>`). Member directory = hash-partitioned AttributeMap (1024 partitions, FNV-1a of the canonical card number); check-in log = sequentially chunked AttributeMap (100 per chunk, `current` + immutable archived chunks), fed by a Channel and a single writer Step.
- `src/controller.ts` – `joinGym`, `leaveGym`, `registerMember`, `updateMember`, `getMember`, `recordCheckIn`, `getCheckInPage`.
- `src/main.ts` – `startGymApplication(serverAddress, cacheDir)` and a demo (`npm run build && node dist/main.js`, with `dexcli dev` running).

Assumptions: card canonical form = all whitespace removed + uppercase; tiers are free text; check-in time is supplied by the front desk (no wall clock in the Flow); leaving a gym force-completes its Flow; the newest page is the live `current` chunk and grows until it holds 100 entries, older pages are immutable; no external services were needed.
