# Expense claims with Dex

A TypeScript Dex Flow and a small localhost HTTP controller. The controller uses the released `@superdurable/dex` 1.45.16 package. Use Node 22 or 24 and a compatible Dex Server; the development setup was checked with dexcli 1.48.0 and its server-zd 0.1.37.

## Run locally

```sh
npm ci
npm run build
npm run visualize
dexcli dev --open=false --flow-rendering-dir .
```

In another terminal run `npm start`. The default Dex address is `127.0.0.1:8801` and the controller listens on `127.0.0.1:3000`; set `DEX_ADDRESS`, `PORT`, and `BLOB_CACHE_DIR` to change them. `dexcli dev` prints its Dex Web address. A local server retains the runs and their Attributes according to its retention configuration.

```sh
curl -s localhost:3000/claims -H 'content-type: application/json' -d '{"claimNumber":"C-1","employee":"alice","manager":"bob","amountCents":51000,"description":"Travel"}'
curl -s localhost:3000/claims/C-1
curl -s localhost:3000/claims/C-1/decisions -H 'content-type: application/json' -d '{"actor":"bob","role":"manager","outcome":"approved","comment":"OK"}'
```

For an escalated claim use `actor: "finance-director"` and `role: "finance_director"`. Outcomes are `approved` and `rejected`; comment is optional. The response is `accepted`, `not_accepted`, or `unknown`. Unknown means the controller could not observe the committed winner within 30 seconds; read the claim again and compare its decision ID with the returned `decisionId`. A successful start returns its Flow ID immediately, so a read may briefly return `starting` before the first Step commits.

## Model and assumptions

- One claim number identifies one Flow, never reused. Identical start retries attach to that Flow; a different claim with the same number conflicts. The claim number and other fields are nonempty; amount is a positive integer in US cents. Employee and manager are stable identity strings. The finance director's fixed identity is `finance-director`.
- The initial Step owns the $500 threshold. For larger amounts the manager decision Channel races a durable three-day Timer in one Step. If both are ready together the Timer wins. The director then has an unlimited wait; the manager's Channel is never consumed again. The waiting Step commits exactly one decision and its role, outcome, comment and unique decision ID. The controller compares its submission's ID with the committed winner, so publishing a decision is not reported as acceptance. The same mechanism handles simultaneous decisions.
- The state Attribute is the authoritative retained read path, including the claim, who must decide, the decision, and the payment number. Approved means awaiting or undergoing payroll; paid means the payment number was committed. Rejection closes the Flow without payment. Automatic approval has no human decision.
- The payment Step uses `expense:<claimNumber>` on every payroll attempt. It calls the provider with a ten-second abort signal, heartbeats between attempts, and continues through prolonged outages; a new Step attempt after a Worker interruption uses the same reference. The fixed payroll function returns a deterministic payment number and makes no external call. Real exactly-once payment depends on a payroll implementation that honors the reference across timeouts, restarts, and retries and respects the abort signal. Provider idempotency retention must cover all retries. Retry policy is bounded to 1000 one-day attempts and one year; an exhausted Flow needs operator recovery. Do not alter the reference for an existing claim.
- This is a local demonstration boundary: caller-supplied actor strings are not authentication. A production host must authenticate the caller, derive the actor from that identity, authorize claim submission and reads, and protect access to Dex and the controller. The Flow also verifies the decision role and assigned actor. No real payroll or directory service, credentials, connectors, or UI are included.
- The Flow schema and Step names are durable contracts. Preserve them for open runs or provide a migration before changing them. Dex owns the state; no separate database or SubFlow is needed.
