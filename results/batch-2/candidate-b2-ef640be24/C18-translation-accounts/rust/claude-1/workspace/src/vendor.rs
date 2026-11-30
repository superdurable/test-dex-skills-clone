//! Stand-in for the vendor translation service: functions with fixed results.

use crate::model::Document;

#[derive(Clone, Debug, Eq, PartialEq)]
pub enum VendorJobState {
    Running,
    Done(String),
    Failed(String),
}

#[derive(Debug)]
pub struct VendorError(pub String);

impl std::fmt::Display for VendorError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "vendor error: {}", self.0)
    }
}
impl std::error::Error for VendorError {}

pub trait Vendor: Send + Sync {
    /// Starts a translation on the account. Idempotent for one `idempotency_key`.
    fn submit_translation(
        &self,
        account_id: &str,
        idempotency_key: &str,
        document: &Document,
    ) -> Result<String, VendorError>;
    fn translation_state(&self, vendor_job: &str) -> Result<VendorJobState, VendorError>;
}

/// Always succeeds at once.
pub struct FixedVendor;

impl Vendor for FixedVendor {
    fn submit_translation(
        &self,
        account_id: &str,
        idempotency_key: &str,
        _document: &Document,
    ) -> Result<String, VendorError> {
        Ok(format!("vendor-{account_id}-{idempotency_key}"))
    }
    fn translation_state(&self, _vendor_job: &str) -> Result<VendorJobState, VendorError> {
        Ok(VendorJobState::Done("fixed translated text".to_string()))
    }
}
