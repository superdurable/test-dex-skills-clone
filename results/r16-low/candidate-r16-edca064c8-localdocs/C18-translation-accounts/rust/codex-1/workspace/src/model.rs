use std::time::Duration;

use dex_sdk::{RetryPolicy, StepOptions, Value};
use serde::{Deserialize, Serialize};

pub const ACCOUNTS: [&str; 4] = ["account-1", "account-2", "account-3", "account-4"];
pub const RUNNING_LIMIT: usize = 25;
pub const WAITING_LIMIT: usize = 500;
pub const VENDOR_LIMIT: Duration = Duration::from_secs(6 * 60 * 60);

// Work stays recoverable even when a queued retry waits through a long outage.
pub fn durable_step<Input: Value>() -> StepOptions<Input> {
    let recovery_window = Duration::from_secs(10 * 365 * 24 * 60 * 60);
    StepOptions::new()
        .wait_for_retry(RetryPolicy::new().total_duration(recovery_window))
        .execute_retry(RetryPolicy::new().total_duration(recovery_window))
}

pub fn account_for(customer: &str) -> &'static str {
    // FNV-1a with fixed constants so the routing survives builds and restarts.
    let hash = customer.bytes().fold(0xcbf29ce484222325_u64, |hash, byte| {
        (hash ^ u64::from(byte)).wrapping_mul(0x100000001b3)
    });
    ACCOUNTS[(hash % ACCOUNTS.len() as u64) as usize]
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
pub struct Document {
    pub customer_id: String,
    pub document_name: String,
    pub target_language: String,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
pub struct Ticket {
    pub submission_number: String,
    pub attempt: u64,
}

impl Ticket {
    pub fn translation_number(&self) -> String {
        format!("T-{}", self.submission_number.trim_start_matches("S-"))
    }

    pub fn job_flow_id(&self) -> String {
        format!("{}-{}", self.translation_number(), self.attempt)
    }
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct VendorResult {
    pub vendor_job_id: String,
    pub submission_number: String,
    pub target_language: String,
    pub status: String,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(tag = "status", rename_all = "snake_case")]
pub enum Outcome {
    Translated { vendor_result: VendorResult },
    Stopped { vendor_result: Option<VendorResult> },
    Failed { reason: String },
}
