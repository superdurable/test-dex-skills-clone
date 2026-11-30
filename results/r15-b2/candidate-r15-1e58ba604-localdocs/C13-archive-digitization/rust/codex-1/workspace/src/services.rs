use std::time::Duration;

use reqwest::{Url, blocking::Client, redirect::Policy};
use serde::{Deserialize, Serialize};

use crate::flow::WorkKind;

pub const HTTP_TIMEOUT: Duration = Duration::from_secs(22 * 60);

pub type Error = Box<dyn std::error::Error + Send + Sync>;

pub struct Services {
    base_url: Url,
    http: Client,
}

#[derive(Serialize)]
struct BoxRequest<'a> {
    reference: &'a str,
    collection_id: &'a str,
    box_number: u16,
}

#[derive(Deserialize)]
struct BoxResponse {
    job_number: String,
    collection_id: String,
    box_number: u16,
}

impl Services {
    pub fn from_env() -> Result<Self, Error> {
        let configured_url = std::env::var("DEX_TEST_SERVICES_URL")?;
        let base_url = Url::parse(&format!("{}/", configured_url.trim_end_matches('/')))?;
        if !matches!(base_url.scheme(), "http" | "https")
            || base_url.host().is_none()
            || base_url.query().is_some()
            || base_url.fragment().is_some()
        {
            return Err("DEX_TEST_SERVICES_URL must be an HTTP(S) base URL".into());
        }
        let http = Client::builder()
            .connect_timeout(Duration::from_secs(10))
            .timeout(HTTP_TIMEOUT)
            .redirect(Policy::none())
            .build()?;
        Ok(Self { base_url, http })
    }

    pub fn digitize(
        &self,
        kind: WorkKind,
        reference: &str,
        collection_id: &str,
        box_number: u16,
    ) -> Result<(), Error> {
        let endpoint = match kind {
            WorkKind::Ocr => "ocr/boxes",
            WorkKind::ColorCorrection => "color-correction/boxes",
        };
        let response = self
            .http
            .post(self.base_url.join(endpoint)?)
            .json(&BoxRequest {
                reference,
                collection_id,
                box_number,
            })
            .send()?;
        if response.status() != reqwest::StatusCode::OK {
            return Err(format!("provider returned HTTP {}", response.status()).into());
        }
        let result: BoxResponse = response.json()?;
        if result.collection_id != collection_id
            || result.box_number != box_number
            || result.job_number.is_empty()
        {
            return Err("provider returned an invalid box result".into());
        }
        Ok(())
    }
}
