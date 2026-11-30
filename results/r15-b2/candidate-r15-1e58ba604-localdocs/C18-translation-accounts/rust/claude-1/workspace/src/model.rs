//! Shared business types, naming rules and process-wide dependencies.

use std::sync::{Arc, OnceLock};

use dex_sdk::Client;
use serde::{Deserialize, Serialize};

/// Number of vendor accounts we hold.
pub const ACCOUNT_COUNT: u32 = 4;
/// Translations one account runs at the same time.
pub const MAX_RUNNING: u32 = 25;
/// Documents one account keeps waiting.
pub const MAX_WAITING: usize = 500;

/// A document as the customer submitted it.
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct DocumentInfo {
    pub submission_number: String,
    pub translation_number: String,
    pub customer_id: String,
    pub document_name: String,
    pub target_language: String,
    pub account: String,
}

/// One offer of a document to an account. `delivery_id` identifies this offer; it is the
/// submission number for the first offer and differs for retries and returned documents.
#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct Delivery {
    pub delivery_id: String,
    pub document: DocumentInfo,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub enum OfferReply {
    Accepted,
    Full,
    Closed,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct AccountStatus {
    pub account: String,
    pub waiting: usize,
    pub running: usize,
    pub intake_closed: bool,
    /// "open" while the account runs, "idle" when it is shut down (or never opened).
    pub state: String,
}

pub fn account_name(index: u32) -> String {
    format!("account-{}", index + 1)
}

pub fn all_accounts() -> Vec<String> {
    (0..ACCOUNT_COUNT).map(account_name).collect()
}

/// A customer always maps to the same account (stable FNV-1a hash, independent of process).
pub fn account_for_customer(customer_id: &str) -> String {
    let mut hash: u64 = 0xcbf29ce484222325;
    for byte in customer_id.as_bytes() {
        hash ^= u64::from(*byte);
        hash = hash.wrapping_mul(0x100000001b3);
    }
    account_name((hash % u64::from(ACCOUNT_COUNT)) as u32)
}

pub fn account_flow_id(account: &str) -> String {
    format!("translation-{account}")
}

pub fn translation_number_for(submission_number: &str) -> String {
    let suffix = submission_number.strip_prefix("S-").unwrap_or(submission_number);
    format!("T-{suffix}")
}

pub fn submission_flow_id(delivery_id: &str) -> String {
    delivery_id.to_string()
}

/// Process-wide dependencies of the Step and RPC code.
pub struct Deps {
    pub client: Arc<Client>,
    pub vendor_url: String,
}

static DEPS: OnceLock<Deps> = OnceLock::new();

pub fn install_deps(deps: Deps) {
    let _ = DEPS.set(deps);
}

pub fn deps() -> &'static Deps {
    DEPS.get().expect("dependencies installed at startup")
}
