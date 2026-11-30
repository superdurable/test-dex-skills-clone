use serde::{Deserialize, Serialize};
use std::time::Duration;

/// Number of vendor accounts we hold.
pub const ACCOUNT_COUNT: u64 = 4;
/// Translations one account runs at the same time.
pub const MAX_RUNNING: i64 = 25;
/// Documents one account keeps waiting; beyond this the account refuses new documents.
pub const MAX_WAITING: i64 = 500;
/// How often an account slot checks that its translation is still open.
pub const POLL_INTERVAL: Duration = Duration::from_secs(5);
/// Pause before offering a document again after its account refused it.
pub const REFUSED_RETRY_DELAY_SECS: u64 = 30;
/// Pause before offering a document again after its account closed its intake while it waited.
pub const RETURNED_RETRY_DELAY_SECS: u64 = 300;

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Document {
    pub number: String,
    pub customer_id: String,
    pub document_name: String,
    pub target_language: String,
    /// Vendor account, fixed by the customer so glossaries stay together.
    pub account: String,
}

/// What an account keeps for one waiting document.
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct QueuedDoc {
    pub number: String,
    pub epoch: i64,
    pub run_id: String,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub enum SubmitReply {
    Accepted,
    Full,
    Closing,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct TranslationResult {
    pub vendor_job_id: String,
}

/// Stable account for a customer (FNV-1a, so every server agrees).
pub fn account_for_customer(customer_id: &str) -> String {
    let mut hash: u64 = 0xcbf29ce484222325;
    for byte in customer_id.as_bytes() {
        hash ^= u64::from(*byte);
        hash = hash.wrapping_mul(0x100000001b3);
    }
    format!("account-{}", hash % ACCOUNT_COUNT + 1)
}

pub fn account_names() -> Vec<String> {
    (1..=ACCOUNT_COUNT).map(|i| format!("account-{i}")).collect()
}

pub fn account_flow_id(account: &str) -> String {
    format!("vendor-{account}")
}
