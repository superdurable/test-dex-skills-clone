//! Fake geocoding, station directory, rostering, and dispatch services with fixed results.

use std::collections::HashSet;
use std::sync::{LazyLock, Mutex};

use serde::{Deserialize, Serialize};

pub const GEOCODING_PROVIDERS: [&str; 3] = ["atlas-geo", "beacon-maps", "compass-locate"];

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Location {
    pub latitude: f64,
    pub longitude: f64,
    pub formatted_address: String,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CrewOffer {
    pub station_id: String,
    pub crew_id: String,
    pub arrival_estimate_minutes: u32,
}

#[derive(Debug)]
pub struct RequestCanceled(pub String);

impl std::fmt::Display for RequestCanceled {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.write_str(&self.0)
    }
}

impl std::error::Error for RequestCanceled {}

/// Each provider bills while a request is open; a canceled request is closed at once.
pub fn locate_address(
    provider: &str,
    caller_address: &str,
    is_canceled: impl Fn() -> bool,
) -> Result<Location, RequestCanceled> {
    if is_canceled() {
        return Err(RequestCanceled(format!("lookup with {provider} closed")));
    }
    let index = GEOCODING_PROVIDERS
        .iter()
        .position(|candidate| *candidate == provider)
        .unwrap_or(0);
    let offset = index as f64 * 0.0001;
    Ok(Location {
        latitude: 47.6062 + offset,
        longitude: -122.3321 + offset,
        formatted_address: caller_address.trim().to_string(),
    })
}

pub struct StationDirectory;

impl StationDirectory {
    /// Returns the IDs of the stations nearest to the location, nearest first.
    pub fn nearest_stations(&self, _location: &Location, count: usize) -> Vec<String> {
        ["station-12", "station-07", "station-31", "station-04", "station-19"]
            .iter()
            .take(count)
            .map(|station| station.to_string())
            .collect()
    }
}

/// A station's rostering system: it always offers a crew.
pub fn request_crew(
    station_id: &str,
    incident_number: &str,
    is_canceled: impl Fn() -> bool,
) -> Result<CrewOffer, RequestCanceled> {
    if is_canceled() {
        return Err(RequestCanceled(format!("crew request to {station_id} withdrawn")));
    }
    Ok(CrewOffer {
        station_id: station_id.to_string(),
        crew_id: format!("{station_id}-crew-for-{incident_number}"),
        arrival_estimate_minutes: 6 + (station_id.len() % 5) as u32,
    })
}

static DISPATCHED_REFERENCES: LazyLock<Mutex<HashSet<String>>> =
    LazyLock::new(|| Mutex::new(HashSet::new()));

/// Drops a repeated dispatch with the same reference.
pub fn dispatch_crew(crew: &CrewOffer, location: &Location, reference: &str) {
    let mut dispatched = DISPATCHED_REFERENCES
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    if dispatched.insert(reference.to_string()) {
        println!(
            "dispatched {} to {} ({reference})",
            crew.crew_id, location.formatted_address
        );
    }
}
