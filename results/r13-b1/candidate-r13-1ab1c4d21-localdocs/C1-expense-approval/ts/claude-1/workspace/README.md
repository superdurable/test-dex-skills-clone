# Expense claims on Dex (TypeScript)

- `src/expense-claim-flow.ts` — the process (`ExpenseClaimFlow`).
- `src/main.ts` — Worker + Client + minimal HTTP controller.

Run: `npm install`, then with a Dex server up:
`DEX_FLOW_SERVICE_ADDRESS=127.0.0.1:8801 DEX_TEST_SERVICES_URL=... PORT=3000 npm start`

| Action | Call |
| --- | --- |
| Submit | `POST /claims {claimNumber, employee, manager, amountUsd, description}` |
| Decide | `POST /claims/:n/decisions {role: "manager"\|"finance_director", decidedBy, approved, comment?}` → 200 accepted, 409 not accepted |
| Read state | `GET /claims/:n` (status, awaiting, decision, paymentNumber) |
| Ops: fire the 3-day timer now | `POST /claims/:n/expire-manager-deadline` |

`MANAGER_DEADLINE_SECONDS` (default 259200 = 3 days) is only for shortening in tests.
