# Expense claims on Dex (TypeScript)

Run: `npm i && npm run build`, start a Dex server, then
`DEX_FLOW_SERVICE_ADDRESS=<host:port> DEX_TEST_SERVICES_URL=<payroll base> PORT=3000 npm start`.

Controller (JSON over HTTP):
- `POST /claims` `{claimNumber, employee, manager, amountUsd, description}` -> 202 (claim number is the Flow ID)
- `GET /claims/:n` -> state: `status` (pending_decision | approved | rejected | paid), `awaiting` (manager / finance_director while pending), `decision`, `paymentNumber`
- `POST /claims/:n/decisions` `{role: manager|finance_director, decider, outcome: approved|rejected, comment?}` -> 200 accepted, 409 `{accepted:false, reason}` if not accepted
- `POST /claims/:n/escalate` skips the manager's 3-day timer (operator/test action)

Assumptions: USD amounts, auto-approval at <= 500; only the employee's named manager may decide as manager;
any finance-director id may decide as finance director; after the 3-day timer fires only the director counts
(an escalation that loses a race to a manager decision commits nothing); payroll is retried (6h per cycle,
then an hour pause, repeatedly) with the fixed reference `expense-claim-<claimNumber>`; closed claims stay readable
while Dex retains the run (7 days by default). Duplicate submission of a claim number returns 202 and attaches to the first.
