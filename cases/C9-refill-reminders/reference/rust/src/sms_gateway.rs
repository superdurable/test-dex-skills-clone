//! A fake SMS gateway with fixed results.

#[derive(Clone, Debug, Default)]
pub struct FakeSmsGateway;

impl FakeSmsGateway {
    /// Sends one text message. The real gateway drops a repeat with the same reference,
    /// so a retry after a timeout never reaches the patient twice.
    pub fn send_text(&self, phone_number: &str, text: &str, reference: &str) -> String {
        println!("SMS to {phone_number} [{reference}]: {text}");
        format!("sms-{reference}")
    }
}
