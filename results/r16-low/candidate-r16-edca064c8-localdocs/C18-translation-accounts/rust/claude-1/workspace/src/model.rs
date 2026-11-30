use std::time::Duration;

use dex_sdk::{FlowStatus, HandlerError, SdkError};
use serde::{Deserialize, Serialize};

/// Vendor accounts we hold.
pub const ACCOUNT_COUNT: u64 = 4;
/// Translations running at the same time per account.
pub const MAX_RUNNING: u32 = 25;
/// Documents waiting per account before it refuses new ones.
pub const MAX_WAITING: usize = 500;
/// A submission offers its document to the account again after this long.
pub const REOFFER_INTERVAL: Duration = Duration::from_secs(15);
/// An account slot looks at its running translation this often.
pub const WATCH_INTERVAL: Duration = Duration::from_secs(15);
/// Practically unlimited retry window for steps that must never lose a document.
pub const NEVER_GIVE_UP: Duration = Duration::from_secs(365 * 24 * 3600);

/// One customer document to translate.
#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct Document {
    pub submission_number: String,
    pub customer_id: String,
    pub document_name: String,
    pub target_language: String,
    pub account: String,
    /// Operator retries of the translation count up; the first run is 0.
    #[serde(default)]
    pub attempt: u32,
    /// Times the account handed this document back (closed intake).
    #[serde(default)]
    pub offer: u32,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct VendorResult {
    pub vendor_job_id: String,
    pub status: String,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct AccountStatus {
    pub account: String,
    /// "open" while the account accepts documents, "closing" when its intake is
    /// closed and running translations finish, "shut down" when no run exists.
    pub state: String,
    pub waiting: usize,
    pub translating: usize,
}

/// Same customer always maps to the same account (stable FNV-1a hash).
pub fn account_for_customer(customer_id: &str) -> String {
    let mut hash: u64 = 0xcbf29ce484222325;
    for byte in customer_id.as_bytes() {
        hash ^= u64::from(*byte);
        hash = hash.wrapping_mul(0x100000001b3);
    }
    format!("account-{}", hash % ACCOUNT_COUNT + 1)
}

pub fn all_accounts() -> Vec<String> {
    (1..=ACCOUNT_COUNT).map(|n| format!("account-{n}")).collect()
}

/// Flow ID of an account's intake run.
pub fn account_flow_id(account: &str) -> String {
    format!("intake-{account}")
}

/// The translation number (Flow ID of the translation job) for a submission.
pub fn translation_number(submission_number: &str) -> String {
    format!("T-{}", submission_number.trim_start_matches("S-"))
}

/// Flow ID of the submission that offers `doc` to its account.
pub fn submission_flow_id(doc: &Document) -> String {
    format!(
        "submission-{}-a{}-o{}",
        doc.submission_number, doc.attempt, doc.offer
    )
}

pub fn status_name(status: FlowStatus) -> &'static str {
    match status {
        FlowStatus::Running => "running",
        FlowStatus::Completed => "completed",
        FlowStatus::Failed => "failed",
        FlowStatus::Canceled => "canceled",
        FlowStatus::Terminated => "terminated",
        _ => "unknown",
    }
}

pub fn handler_error(error: SdkError) -> HandlerError {
    HandlerError::from_error(error)
}

pub fn require_client(
    client: Option<&std::sync::Arc<dex_sdk::Client>>,
) -> Result<&dex_sdk::Client, HandlerError> {
    client
        .map(std::sync::Arc::as_ref)
        .ok_or_else(|| HandlerError::new("ClientUnavailable", "the Dex Client is not ready"))
}
