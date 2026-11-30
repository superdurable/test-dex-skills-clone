//! The document a customer submits, and the one place that picks its vendor account.

use serde::{Deserialize, Serialize};

#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TranslationDocument {
    /// The submission number the customer got; it is also the submission Flow ID.
    pub submission_number: String,
    pub customer_id: String,
    pub document_name: String,
    pub target_language: String,
}

#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TranslatedDocument {
    pub submission_number: String,
    pub vendor_job_id: String,
}

#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VendorAccountLoad {
    pub waiting_documents: usize,
    pub translations_in_progress: u64,
    pub intake_closed: bool,
}

/// The fixed, ordered account set. Changing its size or order remaps customers.
pub const VENDOR_ACCOUNT_FLOW_IDS: [&str; 4] = [
    "vendor-account-0",
    "vendor-account-1",
    "vendor-account-2",
    "vendor-account-3",
];

/// Picks the account by a stable FNV-1a hash of the customer ID, so glossaries stay with one account.
pub fn choose_vendor_account_flow_id(customer_id: &str) -> &'static str {
    let mut hash = 2_166_136_261_u32;
    for byte in customer_id.bytes() {
        hash ^= u32::from(byte);
        hash = hash.wrapping_mul(16_777_619);
    }
    VENDOR_ACCOUNT_FLOW_IDS[hash as usize % VENDOR_ACCOUNT_FLOW_IDS.len()]
}
