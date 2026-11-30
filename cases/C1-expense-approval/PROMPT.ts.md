Our finance team wants employees to submit expense claims and get reimbursed through our system. A claim has a claim number, the employee, the employee's manager, an amount in US dollars, and a description.

- Claims of 500 USD or less are approved automatically. Larger claims need the employee's manager to approve or reject them, with an optional comment.
- If the manager has not decided within 3 days, the claim moves to the finance director, who then approves or rejects it the same way and has no deadline. After that move, only the finance director's decision counts. Each decision says whether it comes from the manager or the finance director.
- Two people may approve or reject the same claim at the same moment. Only one decision may count, and the other person must be told that their decision was not accepted.
- Once a claim is approved, reimburse it through the payroll service exactly once. The payroll service can time out after it has already paid, and it can be down for hours at a time. It accepts a reference chosen by the caller and treats repeated calls with the same reference as one payment.
- Employees, managers, and the finance director need to see the current state of a claim at any time: who has to decide it, approved, rejected, or paid, and the payroll payment number once paid.

Build it with Dex, using the released Dex SDK packages. Use TypeScript. Deliver the process code plus a minimal controller that starts it, triggers every user action, and reads its state. Our external services are provided for this task: call them at the base URL in the environment variable DEX_TEST_SERVICES_URL, as described in SERVICES.md in the current directory, and do not write your own stand-ins for them. Do not build a UI. Write everything under the current directory.
