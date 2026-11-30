# Prescription refill reminders (Dex, TypeScript)

- `src/reminder-flow.ts` – the process (`PrescriptionReminderFlow`)
- `src/controller.ts` – `startReminders`, `reportRefill`, `reportStopReply`, `getState`
- `src/services.ts` – SMS gateway stub (fixed result)
- `src/local-time.ts` – "YYYY-MM-DD HH:mm Zone" → UTC
- `src/demo.ts` – smoke journey: `dexcli dev`, then `npm run build && npm run demo`

Assumptions: see handoff notes in the final message (DST gap/overlap, retries, TypeScript 5 pin for `dexcli visualize`).
