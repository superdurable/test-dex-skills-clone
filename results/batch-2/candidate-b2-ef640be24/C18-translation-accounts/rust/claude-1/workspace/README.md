# Translation service on Dex (Rust)

Flows (all under `src/`):

| Flow | ID | Owns |
| --- | --- | --- |
| `SubmissionFlow` (`submission.rs`) | `submission-<no>` | One submitted document until an account has started its job. Offers it to the customer's account (account = stable FNV-1a hash of the customer ID, mod 4), offers again after 30 s when refused or handed back. |
| `AccountFlow` (`account.rs`) | `account-<0..3>` | One run = one open intake of a vendor account: waiting list (max 500), running set (max 25), refusal when full, closing, shutdown. |
| `TranslationJobFlow` (`translation.rs`) | `translation-<no>` | One document translation against the vendor (polling inside one long Execute). Translation number = submission number. |

- `controller.rs`: submit, close intake, per-account waiting/running counts, submission and translation status.
- `main.rs`: starts Worker and Client, runs every action once. `examples/limits.rs`: 30 documents against a vendor that never finishes (25 run, rest wait, close hands the waiting ones back).
- Vendor is `vendor.rs` (`FixedVendor`, fixed results).
- Run against `dexcli dev`: `DEX_SERVER_ADDRESS=127.0.0.1:8801 cargo run`.

Behavior worth knowing:
- Closing an account hands its waiting documents back to their submissions. They offer again after 30 s, and an offer to a shut-down account opens it again (an offer to a still-closing account is refused and retried).
- Jobs stopped by an operator never report back, so the account checks running jobs every 5 minutes, and on every wake-up while at capacity.
