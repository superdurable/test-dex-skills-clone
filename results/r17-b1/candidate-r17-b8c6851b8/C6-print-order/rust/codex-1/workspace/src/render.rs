use std::{env, time::Duration};

use dex_sdk::{HandlerError, HandlerResult};
use reqwest::{Url, blocking::Client, redirect, retry};
use serde::{Deserialize, Serialize};

use crate::order::Photo;

const HTTP_TIMEOUT: Duration = Duration::from_secs(310);

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct RenderResult {
    pub photo_id: String,
    pub rendered_file: String,
}

#[derive(Serialize)]
struct RenderRequest<'a> {
    order_number: &'a str,
    #[serde(flatten)]
    photo: &'a Photo,
}

pub struct RenderService {
    client: Client,
    endpoint: Url,
}

impl RenderService {
    pub fn from_env() -> Result<Self, Box<dyn std::error::Error>> {
        let base = env::var("DEX_TEST_SERVICES_URL")?;
        let endpoint = Url::parse(&format!("{}/render/photos", base.trim_end_matches('/')))?;
        let client = Client::builder()
            .connect_timeout(Duration::from_secs(10))
            .timeout(HTTP_TIMEOUT)
            .redirect(redirect::Policy::none())
            .retry(retry::never())
            .build()?;
        Ok(Self { client, endpoint })
    }

    pub fn render(&self, order_number: &str, photo: &Photo) -> HandlerResult<RenderResult> {
        let response = self
            .client
            .post(self.endpoint.clone())
            .json(&RenderRequest {
                order_number,
                photo,
            })
            .send()
            .map_err(HandlerError::from_error)?;
        if response.status() != reqwest::StatusCode::OK {
            return Err(HandlerError::new(
                "RenderHttpError",
                format!("render service returned HTTP {}", response.status()),
            ));
        }
        let result: RenderResult = response.json().map_err(HandlerError::from_error)?;
        if result.photo_id != photo.photo_id || result.rendered_file.trim().is_empty() {
            return Err(HandlerError::new(
                "InvalidRenderResult",
                format!("invalid render result for photo {}", photo.photo_id),
            ));
        }
        Ok(result)
    }
}
