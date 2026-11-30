# Budget revision round (Dex, TypeScript)

- `src/budget-revision-round-flow.ts` – the Flow (`BudgetRevisionRoundFlow`).
- `src/services.ts`, `src/fake-services.ts` – service boundary and fixed-result fakes (flags: `failOpenDraft`, `obsolete`, `failSave`, `rejectCheck`).
- `src/controller.ts` – start a round, read its state, wait for its report.
- `src/main.ts` – demo: boots Worker + Client and runs one round.

Run: `dexcli dev` (note its Dex Server address), then
`DEX_FLOW_SERVICE_ADDRESS=<address> npm start`. Check: `npm run typecheck && npm run visualize`.
