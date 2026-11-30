//! Stand-in for the SMS gateway. It returns a fixed result and calls nothing.
//!
//! The real gateway accepts a caller-chosen `reference` and drops repeats with
//! the same reference, so retrying after a timeout never double-sends.

#[derive(Clone, Debug)]
pub struct SmsRequest {
    pub reference: String,
    pub to: String,
    pub body: String,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SmsReceipt {
    pub accepted: bool,
    pub duplicate: bool,
}

#[derive(Clone, Debug)]
pub enum SmsError {
    /// The gateway may or may not have sent the message.
    Timeout,
    Rejected(String),
}

pub type SmsGateway = fn(&SmsRequest) -> Result<SmsReceipt, SmsError>;

/// Fixed result: always accepted.
pub fn fixed_sms_gateway(_request: &SmsRequest) -> Result<SmsReceipt, SmsError> {
    Ok(SmsReceipt { accepted: true, duplicate: false })
}
