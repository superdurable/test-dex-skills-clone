# Expense claims on Dex (TypeScript)

One Flow, `ExpenseClaimFlow`, per claim (Flow ID `expense-claim-<claimNumber>`).

| File | Role |
| --- | --- |
| `src/model.ts` | Claim, status, decision types and codecs; the 500 USD limit and 3-day deadline |
| `src/expense-claim-flow.ts` | The Flow: Steps, state, and the `submitDecision` RPC |
| `src/services.ts` | Payroll service interface and a fixed-result stand-in |
| `src/controller.ts` | Starts Worker and Client; submit, decide as manager / finance director, read status |
| `src/main.ts` | Demo that exercises every action against a Dex Server |

## Flow

`RegisterClaim` → at or below 500 USD: approved automatically → `ReimburseClaim`.
Above: `AwaitManagerDecision` (accepted decision or a 3-day Timer). On the Timer, the status moves
to `awaiting-finance-director-decision` and `AwaitFinanceDirectorDecision` waits with no deadline.
An approval goes to `ReimburseClaim`; a rejection completes the Flow.

- **One decision counts.** `submitDecision` runs under the status Attribute lock. It accepts only
  from the currently pending decider (a manager decision after the move is refused) and only
  from the claim's manager, and the first accepted decision clears `pendingDecider`. Everyone else
  gets `accepted: false` with a reason. The deadline move takes the same lock, so a decision and the
  deadline cannot both win.
- **Pay once.** `ReimburseClaim` calls payroll with reference `expense-claim-<claimNumber>` on every
  attempt, so a retry after a timeout is the same payment. Retries back off to 10 minutes and last
  up to 7 days, then start a new window (`ResumeReimbursement`); the claim stays `approved` until paid.
- **State.** `claim-status` Attribute: stage (`awaiting-manager-decision`,
  `awaiting-finance-director-decision`, `approved`, `rejected`, `paid`), `pendingDecider`, the
  decision (with `decidedBy`: `automatic`, `manager`, or `finance-director`), and `payrollPaymentNumber`.
  `getClaimStatus` reads it with `client.getAttributes`, also after the Flow has closed.

## Run

```bash
npm install
npm run typecheck
dexcli dev                      # separate terminal; default gRPC port 8801
npm run demo                    # DEX_FLOW_SERVICE_ADDRESS overrides 127.0.0.1:8801
```
