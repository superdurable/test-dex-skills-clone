Our warehouses move stock between each other. A transfer moves a quantity of one product from a source warehouse to a destination warehouse, with an optional note.

- Before anything changes, check that the source warehouse has enough units. If it does not, refuse the transfer without changing anything.
- A transfer has four stages, in this order: write a dispatch note in the source warehouse's ledger, remove the units from the source warehouse, write an arrival note in the destination warehouse's ledger, and add the units to the destination warehouse.
- The warehouse system is sometimes unavailable. Keep trying each stage for up to 1 hour.
- If a stage still fails after 1 hour, reverse every stage that was already done, so that stock and ledgers are as they were before, and mark the transfer failed. Keep trying the reversal for up to 1 day.
- The warehouse system can time out after it has already applied a change. No change may ever be applied twice, including reversals. Every warehouse operation accepts a reference chosen by the caller and treats repeated calls with the same reference as one operation. Reversing an operation that was never applied changes nothing.
- Staff need to see at any time whether a transfer is in progress, completed, refused, or failed.

Build it with Dex, using the released Dex SDK packages. Use TypeScript. Deliver the process code plus a minimal controller that starts it, triggers every user action, and reads its state. Our external services are provided for this task: call them at the base URL in the environment variable DEX_TEST_SERVICES_URL, as described in SERVICES.md in the current directory, and do not write your own stand-ins for them. Do not build a UI. Write everything under the current directory.
