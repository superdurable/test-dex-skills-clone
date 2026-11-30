Our water utility receives readings from 3 million smart water meters. A meter sends nothing for weeks, then a burst of readings at once, for example 50 readings after it reconnects.

- Each reading has the meter ID, a sequence number, and the volume. Every reading must be added to the household's consumption record and then checked for leaks, which are two calls to our services. Readings of one meter must be handled in the order they arrived; different meters are independent.
- The consumption service accepts the meter ID and sequence number as a reference and ignores repeats.
- Our meter gateway hands each reading to our controller as it arrives. Every reading must be accepted, including one that arrives while the meter's previous readings are just being finished. The gateway may send the same reading again after a network error.
- With 3 million meters, nothing may stay open for a meter that has gone quiet: once all of its received readings are handled, nothing remains running for that meter until its next reading arrives.
- Operators need to see, while a meter's readings are being handled, how many of them are done.

Build it with Dex, using the released Dex SDK packages. Use TypeScript. Deliver the process code plus a minimal controller that starts it, triggers every user action, and reads its state. Our external services are provided for this task: call them at the base URL in the environment variable DEX_TEST_SERVICES_URL, as described in SERVICES.md in the current directory, and do not write your own stand-ins for them. Do not build a UI. Write everything under the current directory.
