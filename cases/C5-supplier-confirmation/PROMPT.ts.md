When we place a purchase order with a supplier, the supplier has to answer it.

- The supplier can confirm the purchase order or decline it, each with a short note.
- If the supplier has not answered within 48 hours, the purchase order is cancelled automatically so that our buyers can source the goods elsewhere.
- Whichever comes first decides: a confirmation, a decline, or the 48 hours running out. Nothing that arrives afterwards changes the outcome.
- If a confirmation and a decline arrive at the same moment, the confirmation counts.
- A confirmed purchase order is handed to our fulfilment service. A declined or cancelled purchase order is closed.
- Because a late answer does not change the outcome, suppliers and buyers must be able to read the final outcome of any purchase order: confirmed, declined, or cancelled.
- Buyers can cancel a purchase order that is still waiting for an answer, right away.

Build it with Dex, using the released Dex SDK packages. Use TypeScript. Deliver the process code plus a minimal controller that starts it, triggers every user action, and reads its state. Our external services are provided for this task: call them at the base URL in the environment variable DEX_TEST_SERVICES_URL, as described in SERVICES.md in the current directory, and do not write your own stand-ins for them. Do not build a UI. Write everything under the current directory.
