use std::time::Duration;

use anyhow::{Result, ensure};
use dex_sdk::{HandlerError, HandlerResult};
use reqwest::blocking::{Client, Response};
use reqwest::{StatusCode, Url};
use serde::{Deserialize, Serialize};

pub struct SmsGateway {
    http: Client,
    messages_url: Url,
}

#[derive(Serialize)]
struct SmsRequest<'a> {
    reference: &'a str,
    phone_number: &'a str,
    text: &'static str,
    tag: &'a str,
}

#[derive(Deserialize)]
struct SmsReceipt {
    message_id: String,
    reference: String,
}

#[derive(Deserialize)]
struct SmsError {
    error: String,
}

impl SmsGateway {
    pub fn new(base_url: &str) -> Result<Self> {
        let base_url = Url::parse(base_url)?;
        ensure!(
            matches!(base_url.scheme(), "http" | "https") && base_url.host_str().is_some(),
            "DEX_TEST_SERVICES_URL must be an HTTP(S) base URL"
        );
        let messages_url = base_url.join("/sms/messages")?;
        let http = Client::builder()
            .timeout(Duration::from_secs(8))
            .redirect(reqwest::redirect::Policy::none())
            .build()?;
        Ok(Self { http, messages_url })
    }

    pub fn send(&self, reference: &str, phone_number: &str) -> HandlerResult<()> {
        let request = SmsRequest {
            reference,
            phone_number,
            text: "Pharmacy reminder: Your prescription may be due for a refill. Reply STOP to end these reminders.",
            tag: reference,
        };
        let response = self.post(&request)?;
        if response.status() == StatusCode::GATEWAY_TIMEOUT {
            let timeout = response.json::<SmsError>().map_err(|_| {
                HandlerError::new("SmsUnconfirmed", "gateway returned an unreadable timeout")
            })?;
            if timeout.error == "gateway timeout" {
                // This documented response means the first request was applied.
                // A replay with the same reference can recover the original receipt.
                if self
                    .post(&request)
                    .and_then(|reply| confirm(reply, reference))
                    .is_err()
                {
                    tracing::warn!(reference, "SMS applied but receipt replay failed");
                }
                return Ok(());
            }
            return Err(HandlerError::new(
                "SmsUnconfirmed",
                "gateway returned HTTP 504",
            ));
        }
        confirm(response, reference)
    }

    fn post(&self, request: &SmsRequest<'_>) -> HandlerResult<Response> {
        self.http
            .post(self.messages_url.clone())
            .json(request)
            .send()
            .map_err(|_| HandlerError::new("SmsUnconfirmed", "SMS gateway request failed"))
    }
}

fn confirm(response: Response, reference: &str) -> HandlerResult<()> {
    if !response.status().is_success() {
        return Err(HandlerError::new(
            "SmsUnconfirmed",
            format!("gateway returned HTTP {}", response.status().as_u16()),
        ));
    }
    let receipt: SmsReceipt = response.json().map_err(|_| {
        HandlerError::new(
            "SmsUnconfirmed",
            "gateway returned an unreadable SMS receipt",
        )
    })?;
    if receipt.reference != reference || receipt.message_id.is_empty() {
        return Err(HandlerError::new(
            "SmsUnconfirmed",
            "gateway returned an invalid SMS receipt",
        ));
    }
    Ok(())
}
