# Gym directory + check-in log on Dex (TypeScript)

- `src/flows.ts` – process code: `GymFlow` (owns lifecycle), `MemberShardFlow` (16 per gym, one AttributeMap instance per member), `LogSegmentFlow` (5000 check-ins each).
- `src/controller.ts` – `GymController`: starts Worker+Client, exposes openGym/closeGym/registerMember/getMember/updateMember/checkIn/getCheckInPage.
- `src/demo.ts` – end-to-end check (`DEX_FLOW_SERVICE_ADDRESS=host:port npx tsx src/demo.ts`). `npm run typecheck`.
