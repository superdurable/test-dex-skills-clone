//! Shared durable types, limits and naming rules.

use serde::{Deserialize, Serialize};

/// Number of vendor accounts we hold.
pub const ACCOUNT_COUNT: u64 = 4;
/// Translations one account may run at the same time.
pub const MAX_RUNNING_PER_ACCOUNT: usize = 25;
/// Documents one account keeps waiting before it refuses new ones.
pub const MAX_WAITING_PER_ACCOUNT: usize = 500;

pub use crate::translation::{Document, TranslationRequest};

/// Start input of a submission: what the customer handed in.
#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct SubmissionRequest {
    pub submission_no: String,
    pub customer_id: String,
    pub document: Document,
}

/// One offer of a document to an account. `epoch` counts the offers of one submission.
#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct DocumentOffer {
    pub submission_no: String,
    pub epoch: u32,
    pub customer_id: String,
    pub document: Document,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub enum OfferReply {
    Accepted,
    Refused(String),
}

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
pub enum SubmissionEventKind {
    /// The account started the translation job.
    Started,
    /// The account gave the waiting document back (intake closed).
    Returned,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct SubmissionEvent {
    pub epoch: u32,
    pub kind: SubmissionEventKind,
}

/// Durable state of one account run; also what operators read.
#[derive(Clone, Debug, Default, Deserialize, Serialize)]
pub struct AccountState {
    pub waiting: Vec<String>,
    pub running: Vec<String>,
    pub closing: bool,
}

#[derive(Clone, Debug, Default, Deserialize, Serialize)]
pub struct SubmissionStatus {
    pub state: String,
    pub account_id: String,
    pub epoch: u32,
    pub translation_no: String,
}

pub fn account_flow_id(account_id: &str) -> String {
    format!("account-{account_id}")
}
pub fn submission_flow_id(submission_no: &str) -> String {
    format!("submission-{submission_no}")
}
/// The translation number is the Flow ID operators look up, retry and stop by.
pub fn translation_flow_id(translation_no: &str) -> String {
    format!("translation-{translation_no}")
}

/// All documents of one customer go to the same account. FNV-1a is stable across
/// processes and releases, unlike `DefaultHasher`.
pub fn account_for_customer(customer_id: &str) -> String {
    let mut hash: u64 = 0xcbf29ce484222325;
    for byte in customer_id.as_bytes() {
        hash ^= u64::from(*byte);
        hash = hash.wrapping_mul(0x100000001b3);
    }
    format!("{}", hash % ACCOUNT_COUNT)
}

pub fn all_account_ids() -> Vec<String> {
    (0..ACCOUNT_COUNT).map(|n| n.to_string()).collect()
}
