# Budget revision round (Dex, TypeScript)

- `src/flow.ts` – `BudgetRevisionRoundFlow` (the process)
- `src/services.ts` – fake approval/spreadsheet services (flags: `failOpenDraft`, `obsolete`, `failSave`)
- `src/controller.ts` – `startRound`, `getRoundState`, `waitForReport`
- `src/app.ts` – Registry/Worker/Client wiring; `src/demo.ts` – runs a sample round

Run: `dexcli dev`, then `DEX_FLOW_SERVICE_ADDRESS=127.0.0.1:8801 npm run demo`.
