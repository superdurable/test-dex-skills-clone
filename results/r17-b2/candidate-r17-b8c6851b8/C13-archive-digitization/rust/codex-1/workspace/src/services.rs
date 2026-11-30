use std::time::Duration;

use dex_sdk::{HandlerError, HandlerResult};
use reqwest::{StatusCode, Url, blocking::Client, redirect::Policy};
use serde::{Deserialize, Serialize};

use crate::flow::Lane;

pub struct Services {
    base_url: Url,
    client: Client,
}

#[derive(Serialize)]
struct BoxRequest<'a> {
    reference: String,
    collection_id: &'a str,
    box_number: u16,
}

#[derive(Deserialize)]
struct BoxReceipt {
    job_number: String,
    collection_id: String,
    box_number: u16,
}

impl Services {
    pub fn new(base_url: &str) -> Result<Self, Box<dyn std::error::Error>> {
        let base_url = Url::parse(&format!("{}/", base_url.trim_end_matches('/')))?;
        if !matches!(base_url.scheme(), "http" | "https")
            || base_url.query().is_some()
            || base_url.fragment().is_some()
        {
            return Err("DEX_TEST_SERVICES_URL must be an HTTP(S) base URL".into());
        }
        let client = Client::builder()
            .connect_timeout(Duration::from_secs(10))
            .timeout(Duration::from_secs(22 * 60))
            .redirect(Policy::none())
            .build()?;
        Ok(Self { base_url, client })
    }

    pub fn process(&self, lane: Lane, collection_id: &str, box_number: u16) -> HandlerResult<()> {
        let service = lane.key();
        let url = self
            .base_url
            .join(&format!("{service}/boxes"))
            .map_err(HandlerError::from_error)?;
        let request = BoxRequest {
            reference: format!("archive-digitization:{service}:{box_number}:{collection_id}"),
            collection_id,
            box_number,
        };
        let response = self
            .client
            .post(url)
            .json(&request)
            .send()
            .map_err(HandlerError::from_error)?;
        if response.status() != StatusCode::OK {
            return Err(HandlerError::new(
                "ServiceResponse",
                format!(
                    "{service} returned HTTP {} for box {box_number}",
                    response.status()
                ),
            ));
        }
        let receipt = response
            .json::<BoxReceipt>()
            .map_err(HandlerError::from_error)?;
        if receipt.collection_id != collection_id
            || receipt.box_number != box_number
            || receipt.job_number.is_empty()
        {
            return Err(HandlerError::new(
                "UnexpectedReceipt",
                format!("{service} returned an invalid receipt for box {box_number}"),
            ));
        }
        Ok(())
    }
}
