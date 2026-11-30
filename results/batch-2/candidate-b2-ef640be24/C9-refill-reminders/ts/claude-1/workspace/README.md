# Refill reminders (Dex, TypeScript)

- `src/reminder-flow.ts` – `RefillReminderFlow`, one Flow per prescription (ID `refill-reminders-<prescriptionId>`).
- `src/controller.ts` – `startReminders`, `recordRefill`, `recordStopReply`, `getState`.
- `src/external.ts` – fake SMS gateway (fixed result). `src/app.ts` – Worker/Client wiring.
- `src/verify.ts` – real-server check: `dexcli dev`, then `npm run verify -- 127.0.0.1:8801`.
