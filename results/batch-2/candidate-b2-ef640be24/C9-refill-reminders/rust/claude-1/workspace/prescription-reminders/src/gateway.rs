//! Stand-in for the external SMS gateway: returns fixed results, calls nothing.
//!
//! The real gateway drops a repeat of a `reference`, and may time out *after*
//! sending. The Flow therefore passes a reference derived from durable state
//! and treats a timeout like any retryable failure.

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SmsReceipt {
    Accepted,
    /// The gateway already saw this reference and dropped the repeat.
    DuplicateDropped,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SmsError {
    /// The outcome is unknown: the message may or may not have been sent.
    Timeout,
}

impl std::fmt::Display for SmsError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            SmsError::Timeout => write!(f, "SMS gateway timed out"),
        }
    }
}

impl std::error::Error for SmsError {}

/// Fixed-result stub for `POST /sms {reference, to, body}`.
pub fn send_sms(_reference: &str, _patient_phone: &str, _body: &str) -> Result<SmsReceipt, SmsError> {
    Ok(SmsReceipt::Accepted)
}
