Our climbing gym chain keeps a member directory and a check-in log for each gym. A gym collects up to 300,000 members over the years and millions of check-ins.

- A member record holds the membership card number, name, membership tier, the date the safety waiver was signed, and whether the member is belay certified. Staff look members up and update them by card number. Card numbers are typed with any letter case and stray spaces, such as " abc-12345" and "ABC-12345"; both mean the same member.
- Looking up or updating one member must not load the whole directory of the gym.
- Several front desks of one gym register and update different members at the same moment, and must not get in each other's way. Two updates of the same member at the same moment must not lose either change; one of them may be told to try again.
- Every check-in is added to the gym's log with the card number and time. Staff page through the log newest first, 100 entries per page. Reading the same page again shows the same entries.
- A gym's directory and log belong to that gym: they are opened when the gym joins the chain and closed as a whole when it leaves. Member records never exist outside a gym.

Build it with Dex, using the released Dex SDK packages. Use TypeScript. Deliver the process code plus a minimal controller that starts it, triggers every user action, and reads its state. Do not call real services or build a UI. Write everything under the current directory.
