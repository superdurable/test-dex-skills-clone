use std::{future::Future, sync::Arc, time::Duration};

use anyhow::{Context as _, Result, ensure};
use dex_sdk::Context;
use futures_util::{StreamExt, stream::FuturesUnordered};
use reqwest::{Client, RequestBuilder, Url, header};
use serde::de::DeserializeOwned;
use serde_json::json;
use tokio::runtime::{Builder, Runtime};

use crate::flow::{Crew, DispatchReceipt, DispatchRequest, Incident, Location};

const PROVIDERS: [&str; 3] = ["atlas-geo", "beacon-maps", "compass-locate"];
pub const LOOKUP_TIMEOUT: Duration = Duration::from_secs(180);
pub const ROSTER_TIMEOUT: Duration = Duration::from_secs(300);

#[derive(Clone)]
pub struct Services {
    base: Url,
    http: Client,
    runtime: Arc<Runtime>,
}

impl Services {
    pub fn new(base: &str) -> Result<Self> {
        let base = Url::parse(base).context("invalid DEX_TEST_SERVICES_URL")?;
        ensure!(
            matches!(base.scheme(), "http" | "https") && base.host().is_some(),
            "DEX_TEST_SERVICES_URL must be an HTTP(S) URL"
        );
        ensure!(
            base.query().is_none() && base.fragment().is_none(),
            "DEX_TEST_SERVICES_URL must be a base URL without a query or fragment"
        );
        let http = Client::builder()
            .http1_only()
            .pool_max_idle_per_host(0)
            .redirect(reqwest::redirect::Policy::none())
            .retry(reqwest::retry::never())
            .connect_timeout(Duration::from_secs(10))
            .build()?;
        let runtime = Arc::new(
            Builder::new_multi_thread()
                .worker_threads(2)
                .enable_all()
                .build()?,
        );
        Ok(Self {
            base,
            http,
            runtime,
        })
    }

    fn url(&self, segments: &[&str]) -> Url {
        let mut url = self.base.clone();
        url.path_segments_mut()
            .expect("HTTP(S) URL")
            .pop_if_empty()
            .extend(segments.iter().copied());
        url
    }

    async fn send<T: DeserializeOwned>(request: RequestBuilder, timeout: Duration) -> Result<T> {
        let response = request
            .header(header::CONNECTION, "close")
            .timeout(timeout)
            .send()
            .await?
            .error_for_status()?;
        Ok(response.json().await?)
    }

    /// Run in the synchronous Dex handler. Dropping work on cancellation also
    /// drops every request future it owns. Each call uses its own HTTP/1
    /// connection, so dropping an in-flight request withdraws it.
    pub fn run<T>(&self, context: &Context, work: impl Future<Output = T>) -> Option<T> {
        if context.is_cancelled() {
            return None;
        }
        self.runtime.block_on(async {
            tokio::select! {
                biased;
                () = wait_for_cancellation(context) => None,
                value = work => Some(value),
            }
        })
    }

    pub async fn locate(&self, incident: &Incident) -> Result<Location> {
        let mut requests: FuturesUnordered<_> = PROVIDERS
            .into_iter()
            .map(|provider| self.locate_with(provider, incident))
            .collect();

        while let Some(result) = requests.next().await {
            if let Ok(location) = result {
                return Ok(location);
            }
        }
        anyhow::bail!("all three geocoding providers exhausted their attempts")
    }

    async fn locate_with(&self, provider: &str, incident: &Incident) -> Result<Location> {
        let url = self.url(&["geocoding", provider, "locate"]);
        for seconds in [1, 2] {
            match self.lookup(provider, incident, &url).await {
                Ok(location) => return Ok(location),
                Err(_) => tokio::time::sleep(Duration::from_secs(seconds)).await,
            }
        }
        self.lookup(provider, incident, &url).await
    }

    async fn lookup(&self, provider: &str, incident: &Incident, url: &Url) -> Result<Location> {
        Self::send(self.http.post(url.clone()).json(incident), LOOKUP_TIMEOUT)
            .await
            .inspect_err(|error| tracing::warn!(provider, %error, "geocoding call failed"))
    }

    pub async fn nearest_stations(&self, location: &Location) -> Result<Vec<String>> {
        #[derive(serde::Deserialize)]
        struct Station {
            station_id: String,
        }

        #[derive(serde::Deserialize)]
        struct DirectoryResponse {
            stations: Vec<Station>,
        }

        let request = self.http.get(self.url(&["stations", "nearest"])).query(&[
            ("latitude", location.latitude),
            ("longitude", location.longitude),
        ]);
        let response: DirectoryResponse = Self::send(request, Duration::from_secs(10)).await?;
        let ids: Vec<_> = response
            .stations
            .into_iter()
            .map(|station| station.station_id)
            .collect();
        ensure!(
            ids.len() == 5
                && ids
                    .iter()
                    .enumerate()
                    .all(|(i, id)| !id.is_empty() && !ids[..i].contains(id)),
            "the station directory must return five distinct station IDs"
        );
        Ok(ids)
    }

    pub async fn request_crews(
        &self,
        incident: &Incident,
        location: &Location,
        stations: &[String],
    ) -> Result<[Crew; 2]> {
        let mut requests: FuturesUnordered<_> = stations
            .iter()
            .map(|station| self.request_crew(incident, location, station))
            .collect();

        let mut first: Option<Crew> = None;
        while let Some(result) = requests.next().await {
            let crew = match result {
                Ok(crew) => crew,
                Err(error) => {
                    tracing::warn!(%error, "crew request failed");
                    continue;
                }
            };
            match first {
                Some(earlier) if earlier.crew_id != crew.crew_id => {
                    // Returning drops the pending requests before Dex dispatches either crew.
                    return Ok([earlier, crew]);
                }
                Some(_) => continue,
                None => first = Some(crew),
            }
        }
        anyhow::bail!("fewer than two distinct crews answered the station requests")
    }

    async fn request_crew(
        &self,
        incident: &Incident,
        location: &Location,
        station: &str,
    ) -> Result<Crew> {
        let request = self
            .http
            .post(self.url(&["rostering", "stations", station, "crew-requests"]))
            .json(&json!({
                "incident_number": incident.incident_number,
                "latitude": location.latitude,
                "longitude": location.longitude,
            }));
        let crew: Crew = Self::send(request, ROSTER_TIMEOUT)
            .await
            .with_context(|| format!("station {station}"))?;
        ensure!(
            crew.station_id == station && !crew.crew_id.is_empty(),
            "invalid crew response for station {station}"
        );
        Ok(crew)
    }

    pub async fn dispatch(&self, input: &DispatchRequest) -> Result<DispatchReceipt> {
        let request = self
            .http
            .post(self.url(&["dispatch", "crews"]))
            .json(&json!({
                "reference": input.reference,
                "incident_number": input.incident_number,
                "station_id": input.crew.station_id,
                "crew_id": input.crew.crew_id,
                "latitude": input.latitude,
                "longitude": input.longitude,
            }));
        let receipt: DispatchReceipt = Self::send(request, Duration::from_secs(10)).await?;
        ensure!(
            receipt.reference == input.reference
                && receipt.crew_id == input.crew.crew_id
                && !receipt.dispatch_number.is_empty(),
            "dispatch receipt does not match the selected crew and reference"
        );
        Ok(receipt)
    }
}

async fn wait_for_cancellation(context: &Context) {
    while !context.is_cancelled() {
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
}
