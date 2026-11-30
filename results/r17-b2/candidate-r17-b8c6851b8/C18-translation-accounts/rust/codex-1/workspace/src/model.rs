use serde::{Deserialize, Serialize};
use std::time::{Duration, SystemTime};

pub const ACCOUNTS: [&str; 4] = ["account-1", "account-2", "account-3", "account-4"];
pub const RUNNING_LIMIT: usize = 25;
pub const WAITING_LIMIT: usize = 500;
pub const VENDOR_WINDOW: Duration = Duration::from_secs(6 * 60 * 60);

pub fn account_for(customer: &str) -> &'static str {
    // FNV-1a uses fixed constants and is independent of process, platform, and Rust version.
    let hash = customer.bytes().fold(0xcbf29ce484222325_u64, |hash, byte| {
        (hash ^ u64::from(byte)).wrapping_mul(0x100000001b3)
    });
    ACCOUNTS[(hash % ACCOUNTS.len() as u64) as usize]
}

pub fn unix_micros(time: SystemTime) -> u64 {
    time.duration_since(SystemTime::UNIX_EPOCH)
        .unwrap_or_default()
        .as_micros() as u64
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct Document {
    pub submission_number: String,
    pub customer_id: String,
    pub document_name: String,
    pub target_language: String,
    pub account: String,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
pub struct Ticket {
    pub translation_number: String,
    pub run_id: String,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct VendorResult {
    pub vendor_job_id: String,
    pub submission_number: String,
    pub target_language: String,
    pub status: String,
}
