Our exam board grades scanned answer sheets in marking sessions. A session has a session number and starts with the first batch of sheets from the scanning stations.

- More sheets arrive in bursts from the scanning stations while the session is open. Stations send them by session number.
- Grading one sheet is already its own tracked job in our system: markers look it up and regrade it by its own grading number, and it takes from a minute to an hour. Write a simple version of the grading job as well; it calls the provided scoring service. One scoring call answers within an hour.
- Our scoring license allows at most 10 sheets of a session to be graded at the same time.
- A session keeps at most 2,000 sheets waiting. A station that sends a sheet while the session is full is told to send it again later.
- A session ends by itself as soon as no sheet is waiting and none is being graded. A sheet accepted at that very moment must not be lost; it is graded before the session ends. A sheet sent after the session has ended is refused, and the station is told so.
- Marking leads need to see how many sheets of a session are graded, being graded, and waiting.

Build it with Dex, using the released Dex SDK packages. Use TypeScript. Deliver the process code plus a minimal controller that starts it, triggers every user action, and reads its state. Our external services are provided for this task: call them at the base URL in the environment variable DEX_TEST_SERVICES_URL, as described in SERVICES.md in the current directory, and do not write your own stand-ins for them. Do not build a UI. Write everything under the current directory.
