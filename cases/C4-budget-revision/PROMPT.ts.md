Each quarter our finance team runs one revision round on the shared regional budget balance. A round starts with a list of adjustments, one per department head; the number of departments varies from round to round.

- First, each department's approval service checks that department's adjustment. A check can take hours, so the checks of all departments run at the same time, and an adjustment is applied as soon as its check passes. The order between departments does not matter. One call to the approval service answers within 4 hours.
- Applying an adjustment has three stages: open a revision draft in our spreadsheet service, compute the revised figures (a slow call that can take minutes), and save the revised sheet. One compute call to the spreadsheet service answers within 5 minutes.
- Every adjustment must be computed from the budget as the previous adjustment saved it. So two adjustments may never be between opening a draft and saving it at the same time.
- Each stage is retried on its own if it fails; a failed save is retried without computing again. After 2 failed attempts at any stage, the adjustment is recorded as failed.
- While computing, the spreadsheet service may report that the adjustment is obsolete. Then it is recorded as withdrawn and nothing is saved.
- A failed or withdrawn adjustment must never hold up the other adjustments.
- When every adjustment is saved, failed, or withdrawn, the round ends with a report that lists each department's outcome and when its adjustment started and finished being applied. Finance staff need to read that report.

Build it with Dex, using the released Dex SDK packages. Use TypeScript. Deliver the process code plus a minimal controller that starts it, triggers every user action, and reads its state. Our external services are provided for this task: call them at the base URL in the environment variable DEX_TEST_SERVICES_URL, as described in SERVICES.md in the current directory, and do not write your own stand-ins for them. Do not build a UI. Write everything under the current directory.
