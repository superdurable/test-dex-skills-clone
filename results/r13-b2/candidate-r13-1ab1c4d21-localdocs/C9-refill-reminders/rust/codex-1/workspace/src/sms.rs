use std::time::Duration;

use reqwest::{StatusCode, Url, blocking::Client, redirect::Policy};
use serde::{Deserialize, Serialize};

use crate::AppResult;

pub struct SmsGateway {
    http: Client,
    endpoint: Url,
}

#[derive(Serialize)]
struct SmsMessage<'a> {
    reference: &'a str,
    phone_number: &'a str,
    text: &'static str,
}

#[derive(Deserialize)]
struct Receipt {
    message_id: String,
    reference: String,
}

#[derive(Deserialize)]
struct GatewayError {
    error: String,
}

pub enum SendOutcome {
    Accepted,
    Unconfirmed,
}

impl SmsGateway {
    pub fn new(base: &str) -> AppResult<Self> {
        let base = Url::parse(base)?;
        let endpoint = base.join("/sms/messages")?;
        let http = Client::builder()
            .connect_timeout(Duration::from_secs(2))
            .timeout(Duration::from_secs(6))
            .redirect(Policy::none())
            .build()?;
        Ok(Self { http, endpoint })
    }

    pub fn send(
        &self,
        phone_number: &str,
        reference: &str,
        is_cancelled: impl FnOnce() -> bool,
    ) -> SendOutcome {
        let message = SmsMessage {
            reference,
            phone_number,
            text: "Your prescription is due for a refill. Contact your pharmacy to refill it. Reply STOP to end these reminders.",
        };

        // The documented 504 response means this gateway already applied the
        // send. Replay once for the original receipt using the same reference.
        match self.submit(&message) {
            GatewayReply::TimeoutAfterApply => {
                if !is_cancelled() {
                    self.submit(&message);
                }
                SendOutcome::Accepted
            }
            GatewayReply::Receipt => SendOutcome::Accepted,
            GatewayReply::Unconfirmed => SendOutcome::Unconfirmed,
        }
    }

    fn submit(&self, message: &SmsMessage<'_>) -> GatewayReply {
        let response = match self.http.post(self.endpoint.clone()).json(message).send() {
            Ok(response) => response,
            Err(error) => {
                tracing::warn!(timeout = error.is_timeout(), "SMS request has no response");
                return GatewayReply::Unconfirmed;
            }
        };
        match response.status() {
            StatusCode::GATEWAY_TIMEOUT => {
                if response
                    .json::<GatewayError>()
                    .is_ok_and(|body| body.error == "gateway timeout")
                {
                    GatewayReply::TimeoutAfterApply
                } else {
                    tracing::warn!("SMS request timed out without gateway confirmation");
                    GatewayReply::Unconfirmed
                }
            }
            StatusCode::OK => match response.json::<Receipt>() {
                Ok(receipt)
                    if receipt.reference == message.reference && !receipt.message_id.is_empty() =>
                {
                    GatewayReply::Receipt
                }
                _ => {
                    tracing::warn!("SMS gateway returned an invalid receipt");
                    GatewayReply::Unconfirmed
                }
            },
            status => {
                tracing::warn!(%status, "SMS request was not confirmed");
                GatewayReply::Unconfirmed
            }
        }
    }
}

enum GatewayReply {
    Receipt,
    TimeoutAfterApply,
    Unconfirmed,
}
