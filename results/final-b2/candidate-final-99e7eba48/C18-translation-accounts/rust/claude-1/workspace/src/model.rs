use serde::{Deserialize, Serialize};

/// Number of vendor accounts we hold.
pub const ACCOUNT_COUNT: u8 = 4;
/// Translations one account may run at the same time.
pub const MAX_RUNNING_PER_ACCOUNT: usize = 25;
/// Documents one account keeps waiting before it refuses new ones.
pub const MAX_WAITING_PER_ACCOUNT: i64 = 500;

/// A customer document handed to the translation service.
/// `id` is the submission number the customer received.
#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
pub struct Document {
    pub id: String,
    pub customer_id: String,
    pub source_language: String,
    pub target_language: String,
    pub content_ref: String,
}

/// All documents of one customer go to the same account, because glossaries are kept per account.
/// FNV-1a keeps the mapping stable across releases and platforms.
pub fn account_for_customer(customer_id: &str) -> u8 {
    let mut hash: u64 = 0xcbf29ce484222325;
    for byte in customer_id.as_bytes() {
        hash ^= u64::from(*byte);
        hash = hash.wrapping_mul(0x100000001b3);
    }
    (hash % u64::from(ACCOUNT_COUNT)) as u8
}

pub fn account_flow_id(account: u8) -> String {
    format!("account-{account}")
}

pub fn submission_flow_id(submission_number: &str) -> String {
    format!("submission-{submission_number}")
}

/// The translation number operators use to look up, retry or stop a translation.
pub fn translation_flow_id(document_id: &str) -> String {
    format!("translation-{document_id}")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn customer_routing_is_stable_and_in_range() {
        assert_eq!(account_for_customer("acme"), account_for_customer("acme"));
        for customer in ["a", "b", "acme", "globex", "初"] {
            assert!(account_for_customer(customer) < ACCOUNT_COUNT);
        }
    }
}
