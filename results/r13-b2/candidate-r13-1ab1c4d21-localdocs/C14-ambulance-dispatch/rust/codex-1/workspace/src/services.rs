use std::time::Duration;

use dex_sdk::{Context, HandlerError, HandlerResult};
use reqwest::{Client, RequestBuilder, Url, header::CONNECTION};
use serde::{Deserialize, Serialize, de::DeserializeOwned};
use serde_json::json;
use tokio::runtime::Handle;

pub const LOOKUP_TIMEOUT: Duration = Duration::from_secs(185);
pub const CREW_TIMEOUT: Duration = Duration::from_secs(305);
pub const SHORT_TIMEOUT: Duration = Duration::from_secs(10);

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct Location {
    pub provider: String,
    pub latitude: f64,
    pub longitude: f64,
    pub formatted_address: String,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct Crew {
    pub station_id: String,
    pub crew_id: String,
    pub arrival_estimate_minutes: u32,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct Receipt {
    pub dispatch_number: String,
    pub crew_id: String,
    pub reference: String,
}

#[derive(Deserialize)]
struct Directory {
    stations: Vec<Station>,
}

#[derive(Deserialize)]
struct Station {
    station_id: String,
}

#[derive(Clone)]
pub struct Services {
    base: Url,
    http: Client,
    runtime: Handle,
}

impl Services {
    pub fn new(base: &str, runtime: Handle) -> Result<Self, Box<dyn std::error::Error>> {
        let base = Url::parse(base)?;
        if !matches!(base.scheme(), "http" | "https")
            || base.host_str().is_none()
            || base.query().is_some()
            || base.fragment().is_some()
        {
            return Err("DEX_TEST_SERVICES_URL must be an HTTP(S) base URL".into());
        }
        let http = Client::builder()
            .http1_only()
            .redirect(reqwest::redirect::Policy::none())
            .retry(reqwest::retry::never())
            .connect_timeout(SHORT_TIMEOUT)
            .build()?;
        Ok(Self {
            base,
            http,
            runtime,
        })
    }

    pub fn locate(
        &self,
        context: &Context,
        provider: &str,
        incident_number: &str,
        address: &str,
    ) -> HandlerResult<Option<Location>> {
        self.send(
            context,
            self.http
                .post(self.url(&["geocoding", provider, "locate"]))
                .json(&json!({ "incident_number": incident_number, "address": address })),
            LOOKUP_TIMEOUT,
        )
    }

    pub fn nearest(
        &self,
        context: &Context,
        location: &Location,
    ) -> HandlerResult<Option<Vec<String>>> {
        let response: Option<Directory> = self.send(
            context,
            self.http.get(self.url(&["stations", "nearest"])).query(&[
                ("latitude", location.latitude),
                ("longitude", location.longitude),
            ]),
            SHORT_TIMEOUT,
        )?;
        Ok(response.map(|response| {
            response
                .stations
                .into_iter()
                .map(|station| station.station_id)
                .collect()
        }))
    }

    pub fn request_crew(
        &self,
        context: &Context,
        station_id: &str,
        incident_number: &str,
        location: &Location,
    ) -> HandlerResult<Option<Crew>> {
        self.send(
            context,
            self.http
                .post(self.url(&["rostering", "stations", station_id, "crew-requests"]))
                .json(&json!({
                    "incident_number": incident_number,
                    "latitude": location.latitude,
                    "longitude": location.longitude
                })),
            CREW_TIMEOUT,
        )
    }

    pub fn dispatch(
        &self,
        context: &Context,
        incident_number: &str,
        location: &Location,
        crew: &Crew,
        reference: &str,
    ) -> HandlerResult<Option<Receipt>> {
        self.send(
            context,
            self.http
                .post(self.url(&["dispatch", "crews"]))
                .json(&json!({
                    "reference": reference,
                    "incident_number": incident_number,
                    "station_id": crew.station_id,
                    "crew_id": crew.crew_id,
                    "latitude": location.latitude,
                    "longitude": location.longitude
                })),
            SHORT_TIMEOUT,
        )
    }

    fn url(&self, path: &[&str]) -> Url {
        let mut url = self.base.clone();
        url.path_segments_mut()
            .expect("validated HTTP(S) base URL")
            .pop_if_empty()
            .extend(path);
        url
    }

    fn send<T: DeserializeOwned>(
        &self,
        context: &Context,
        request: RequestBuilder,
        timeout: Duration,
    ) -> HandlerResult<Option<T>> {
        self.runtime.block_on(async {
            let cancellation = async {
                while !context.is_cancelled() {
                    tokio::time::sleep(Duration::from_millis(20)).await;
                }
            };
            let response = async {
                request
                    .header(CONNECTION, "close")
                    .timeout(timeout)
                    .send()
                    .await?
                    .error_for_status()?
                    .json::<T>()
                    .await
            };

            // Dropping the request future closes its in-flight HTTP/1.1 connection.
            tokio::select! {
                biased;
                _ = cancellation => Ok(None),
                result = response => result.map(Some).map_err(|error| {
                    HandlerError::from_error(error.without_url())
                }),
            }
        })
    }
}
