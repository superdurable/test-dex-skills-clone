use std::{future::Future, sync::Arc, time::Duration};

use anyhow::{Context as _, Result, ensure};
use dex_sdk::{Context, HandlerError, HandlerResult};
use reqwest::{Client, RequestBuilder, Url, header::CONNECTION};
use serde::{Deserialize, Serialize, de::DeserializeOwned};
use tokio::{runtime::Runtime, time};

use crate::incident::Incident;

pub const LOOKUP_TIMEOUT: Duration = Duration::from_secs(185);
pub const CREW_TIMEOUT: Duration = Duration::from_secs(305);
pub const QUICK_TIMEOUT: Duration = Duration::from_secs(10);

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
pub struct DispatchReceipt {
    pub dispatch_number: String,
    pub crew_id: String,
    pub reference: String,
}

#[derive(Deserialize)]
struct Station {
    station_id: String,
}

#[derive(Deserialize)]
struct NearestStations {
    stations: Vec<Station>,
}

#[derive(Clone, Default)]
pub struct Services(Option<Arc<Http>>);

struct Http {
    base: Url,
    client: Client,
    runtime: Runtime,
}

impl Services {
    pub fn from_env() -> Result<Self> {
        let raw = std::env::var("DEX_TEST_SERVICES_URL").context("set DEX_TEST_SERVICES_URL")?;
        let base = Url::parse(&raw).context("invalid DEX_TEST_SERVICES_URL")?;
        ensure!(
            matches!(base.scheme(), "http" | "https")
                && base.host().is_some()
                && base.query().is_none()
                && base.fragment().is_none(),
            "DEX_TEST_SERVICES_URL must be an HTTP(S) base URL"
        );
        let client = Client::builder()
            // Dropping an in-flight HTTP/1 request closes its dedicated connection.
            .http1_only()
            .pool_max_idle_per_host(0)
            .connect_timeout(Duration::from_secs(5))
            .redirect(reqwest::redirect::Policy::none())
            .retry(reqwest::retry::never())
            .build()?;
        let runtime = tokio::runtime::Builder::new_multi_thread()
            .worker_threads(1)
            .enable_all()
            .build()?;
        Ok(Self(Some(Arc::new(Http {
            base,
            client,
            runtime,
        }))))
    }

    fn http(&self) -> HandlerResult<&Http> {
        self.0.as_deref().ok_or_else(|| {
            HandlerError::new(
                "MissingConfiguration",
                "services must be configured on the worker",
            )
        })
    }

    pub fn locate(
        &self,
        context: &Context,
        provider: &str,
        incident: &Incident,
    ) -> HandlerResult<Location> {
        let http = self.http()?;
        let response: Location = http.call(
            context,
            http.client
                .post(http.url(&["geocoding", provider, "locate"]))
                .json(incident),
            LOOKUP_TIMEOUT,
        )?;
        if response.provider != provider
            || !(-90.0..=90.0).contains(&response.latitude)
            || !(-180.0..=180.0).contains(&response.longitude)
        {
            return Err(HandlerError::new(
                "InvalidLocation",
                "invalid geocoding response",
            ));
        }
        Ok(response)
    }

    pub fn stations(&self, context: &Context, location: &Location) -> HandlerResult<Vec<String>> {
        let http = self.http()?;
        let response: NearestStations = http.call(
            context,
            http.client.get(http.url(&["stations", "nearest"])).query(&[
                ("latitude", location.latitude),
                ("longitude", location.longitude),
            ]),
            QUICK_TIMEOUT,
        )?;
        Ok(response
            .stations
            .into_iter()
            .map(|station| station.station_id)
            .collect())
    }

    pub fn request_crew(
        &self,
        context: &Context,
        incident_number: &str,
        location: &Location,
        station_id: &str,
    ) -> HandlerResult<Crew> {
        let http = self.http()?;
        let crew: Crew = http.call(
            context,
            http.client
                .post(http.url(&["rostering", "stations", station_id, "crew-requests"]))
                .json(&serde_json::json!({
                    "incident_number": incident_number,
                    "latitude": location.latitude,
                    "longitude": location.longitude,
                })),
            CREW_TIMEOUT,
        )?;
        if crew.station_id != station_id || crew.crew_id.trim().is_empty() {
            return Err(HandlerError::new(
                "InvalidCrew",
                "invalid station crew response",
            ));
        }
        Ok(crew)
    }

    pub fn dispatch(
        &self,
        context: &Context,
        incident_number: &str,
        location: &Location,
        crew: &Crew,
        reference: &str,
    ) -> HandlerResult<DispatchReceipt> {
        let http = self.http()?;
        let receipt: DispatchReceipt = http.call(
            context,
            http.client
                .post(http.url(&["dispatch", "crews"]))
                .json(&serde_json::json!({
                    "reference": reference,
                    "incident_number": incident_number,
                    "station_id": crew.station_id,
                    "crew_id": crew.crew_id,
                    "latitude": location.latitude,
                    "longitude": location.longitude,
                })),
            QUICK_TIMEOUT,
        )?;
        if receipt.reference != reference
            || receipt.crew_id != crew.crew_id
            || receipt.dispatch_number.trim().is_empty()
        {
            return Err(HandlerError::new(
                "InvalidDispatchReceipt",
                "dispatch receipt does not match the request",
            ));
        }
        Ok(receipt)
    }
}

impl Http {
    fn url(&self, parts: &[&str]) -> Url {
        let mut url = self.base.clone();
        url.path_segments_mut()
            .expect("HTTP URL supports path segments")
            .pop_if_empty()
            .extend(parts);
        url
    }

    fn call<T: DeserializeOwned>(
        &self,
        context: &Context,
        request: RequestBuilder,
        timeout: Duration,
    ) -> HandlerResult<T> {
        let response = async {
            request
                .header(CONNECTION, "close")
                .timeout(timeout)
                .send()
                .await?
                .error_for_status()?
                .json()
                .await
        };
        self.runtime.block_on(cancellable(context, response))
    }
}

async fn cancellable<T>(
    context: &Context,
    request: impl Future<Output = reqwest::Result<T>>,
) -> HandlerResult<T> {
    let cancelled = async {
        while !context.is_cancelled() {
            time::sleep(Duration::from_millis(5)).await;
        }
    };
    // The request is scoped to this select. On cancellation its future and
    // response body are dropped before control returns to the Dex handler.
    tokio::select! {
        biased;
        () = cancelled => Err(HandlerError::new("Cancelled", "Dex cancelled the HTTP request")),
        result = request => result.map_err(HandlerError::from_error),
    }
}
