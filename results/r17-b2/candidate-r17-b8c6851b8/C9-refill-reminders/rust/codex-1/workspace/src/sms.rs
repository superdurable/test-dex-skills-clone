use std::time::Duration;

use dex_sdk::{HandlerError, HandlerResult};
use serde::{Deserialize, Serialize};
use url::Url;

pub const REQUEST_TIMEOUT: Duration = Duration::from_secs(5);

#[derive(Clone)]
pub struct SmsGateway {
    endpoint: Url,
    agent: ureq::Agent,
}

#[derive(Serialize)]
struct SendText<'a> {
    reference: &'a str,
    phone_number: &'a str,
    text: &'static str,
    tag: &'a str,
}

#[derive(Deserialize)]
struct GatewayError {
    error: String,
}

impl SmsGateway {
    pub fn new(base_url: &str) -> Result<Self, Box<dyn std::error::Error>> {
        let endpoint = Url::parse(&format!("{}/sms/messages", base_url.trim_end_matches('/')))?;
        if !matches!(endpoint.scheme(), "http" | "https")
            || endpoint.host_str().is_none()
            || endpoint.query().is_some()
            || endpoint.fragment().is_some()
        {
            return Err("DEX_TEST_SERVICES_URL must be an HTTP(S) base URL".into());
        }
        let agent = ureq::Agent::new_with_config(
            ureq::Agent::config_builder()
                .timeout_global(Some(REQUEST_TIMEOUT))
                .http_status_as_error(false)
                .max_redirects(0)
                .build(),
        );
        Ok(Self { endpoint, agent })
    }

    pub fn send(&self, reference: &str, phone_number: &str) -> HandlerResult<()> {
        let mut response = self
            .agent
            .post(self.endpoint.as_str())
            .send_json(SendText {
                reference,
                phone_number,
                text: "Your prescription is due for a refill. Contact your pharmacy to refill it. Reply STOP to end these reminders.",
                tag: reference,
            })
            .map_err(|_| HandlerError::new("SmsTransport", "SMS request outcome is unknown"))?;

        match response.status().as_u16() {
            200 => Ok(()),
            // The provided gateway guarantees that this response follows application.
            504 if response
                .body_mut()
                .read_json::<GatewayError>()
                .is_ok_and(|body| body.error == "gateway timeout") =>
            {
                Ok(())
            }
            status => Err(HandlerError::new(
                "SmsGateway",
                format!("SMS gateway returned HTTP {status}"),
            )),
        }
    }
}
