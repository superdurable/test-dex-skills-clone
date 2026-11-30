use std::time::Duration;

use anyhow::Result;
use dex_sdk::{HandlerError, HandlerResult};
use reqwest::{StatusCode, Url, blocking::Client, redirect::Policy};
use serde::{Deserialize, Serialize};

use crate::flow::{Collection, Lane};

pub(crate) struct Services {
    http: Client,
    base_url: Url,
}

#[derive(Serialize)]
struct BoxRequest<'a> {
    reference: String,
    collection_id: &'a str,
    box_number: u32,
}

#[derive(Deserialize)]
struct BoxResponse {
    job_number: String,
    collection_id: String,
    box_number: u32,
}

impl Services {
    pub(crate) fn new(base_url: &str) -> Result<Self> {
        let base_url = Url::parse(&format!("{}/", base_url.trim_end_matches('/')))?;
        anyhow::ensure!(
            matches!(base_url.scheme(), "http" | "https")
                && base_url.host().is_some()
                && base_url.query().is_none()
                && base_url.fragment().is_none(),
            "DEX_TEST_SERVICES_URL must be an HTTP(S) base URL"
        );

        let http = Client::builder()
            .connect_timeout(Duration::from_secs(10))
            .timeout(Duration::from_secs(22 * 60))
            .redirect(Policy::none())
            .build()?;
        Ok(Self { http, base_url })
    }

    // A confirmed rejection ends this lane. An unknown outcome retries with the same key.
    pub(crate) fn process_box(
        &self,
        lane: Lane,
        collection: &Collection,
        box_number: u32,
    ) -> HandlerResult<Option<String>> {
        let path = lane.service_path();
        let url = self.base_url.join(path).map_err(HandlerError::from_error)?;
        let request = BoxRequest {
            reference: format!(
                "city-archive/{path}/{}/{box_number}",
                collection.collection_id
            ),
            collection_id: &collection.collection_id,
            box_number,
        };
        let response = self
            .http
            .post(url)
            .json(&request)
            .send()
            .map_err(HandlerError::from_error)?;
        let status = response.status();

        if status.is_client_error()
            && !matches!(
                status,
                StatusCode::REQUEST_TIMEOUT | StatusCode::CONFLICT | StatusCode::TOO_MANY_REQUESTS
            )
        {
            return Ok(Some(format!(
                "{path} rejected box {box_number} with HTTP {status}"
            )));
        }
        if status != StatusCode::OK {
            return Err(HandlerError::new(
                "ServiceResponse",
                format!("{path} returned HTTP {status} for box {box_number}"),
            ));
        }

        let result: BoxResponse = response.json().map_err(HandlerError::from_error)?;
        if result.collection_id != collection.collection_id
            || result.box_number != box_number
            || result.job_number.is_empty()
        {
            return Err(HandlerError::new(
                "ServiceResponseMismatch",
                format!("{path} did not confirm the expected collection and box {box_number}"),
            ));
        }
        Ok(None)
    }
}
