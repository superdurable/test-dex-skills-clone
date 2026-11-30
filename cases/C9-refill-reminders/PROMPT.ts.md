Our pharmacy chain reminds patients to refill their prescriptions. When a prescription is filled, the patient picks a local date and time for the first reminder. Our partner pharmacies enter it as text with a time zone, such as "2026-12-01 09:00 Europe/Berlin".

- The first reminder goes out at that time. After that, a reminder goes out every 3 days.
- Reminders end for good as soon as the patient refills the prescription or replies STOP. No new reminder may be sent after that; a reminder that is already being sent may still arrive. The pharmacist must see which of the two ended them.
- Some partner pharmacies enter times that cannot be read. Then the first reminder goes out right away, the rest follow every 3 days, and the pharmacist sees that the chosen time was unreadable. Such a prescription must not fail or get stuck.
- Reminders are sent by text message through an SMS gateway that may time out after sending. It accepts a reference chosen by the caller and drops repeats with the same reference. A patient must never get the same reminder twice.
- A prescription can keep reminding for many months. Pharmacists need to see how many reminders were sent.

Build it with Dex, using the released Dex SDK packages. Use TypeScript. Deliver the process code plus a minimal controller that starts it, triggers every user action, and reads its state. Our external services are provided for this task: call them at the base URL in the environment variable DEX_TEST_SERVICES_URL, as described in SERVICES.md in the current directory, and do not write your own stand-ins for them. Do not build a UI. Write everything under the current directory.
