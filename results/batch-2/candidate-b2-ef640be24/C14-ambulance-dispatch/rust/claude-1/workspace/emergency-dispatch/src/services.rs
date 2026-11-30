//! External services and their fixed-result stand-ins.
//!
//! The Flow depends only on the traits. The `Fake*` types return fixed results
//! and record calls, so tests can check that requests were ended and that a
//! crew was dispatched once.

use std::collections::{HashMap, HashSet};
use std::fmt;
use std::sync::{Arc, Mutex};

use serde::{Deserialize, Serialize};

pub const PROVIDERS: [&str; 3] = ["alpha", "bravo", "charlie"];
pub const NEAREST_STATION_COUNT: usize = 5;

#[derive(Clone, Debug, PartialEq, Deserialize, Serialize)]
pub struct Location {
    pub latitude: f64,
    pub longitude: f64,
    pub formatted_address: String,
}

#[derive(Clone, Debug, PartialEq, Deserialize, Serialize)]
pub struct Station {
    pub id: String,
    pub name: String,
    pub latitude: f64,
    pub longitude: f64,
}

/// A station's automatic answer: a crew and its arrival estimate.
#[derive(Clone, Debug, PartialEq, Deserialize, Serialize)]
pub struct CrewOffer {
    pub station_id: String,
    pub crew_id: String,
    pub eta_minutes: u32,
}

#[derive(Debug)]
pub struct ServiceError(pub String);

impl fmt::Display for ServiceError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.0)
    }
}

impl std::error::Error for ServiceError {}

/// A geocoding provider. A request is billed from `open` until `close`.
/// `open` and `close` are idempotent per `(provider, request_key)`.
pub trait Geocoding: Send + Sync {
    fn open(&self, provider: &str, request_key: &str, address: &str) -> Result<(), ServiceError>;
    /// `Ok(None)` while the provider is still working.
    fn poll(&self, provider: &str, request_key: &str) -> Result<Option<Location>, ServiceError>;
    fn close(&self, provider: &str, request_key: &str);
}

/// The stations' rostering systems. `request_crew` and `withdraw` are
/// idempotent per `(station, reference)`.
pub trait Roster: Send + Sync {
    fn request_crew(&self, station_id: &str, reference: &str) -> Result<(), ServiceError>;
    fn poll_crew(&self, station_id: &str, reference: &str) -> Result<Option<CrewOffer>, ServiceError>;
    fn withdraw(&self, station_id: &str, reference: &str);
}

/// The dispatch service drops repeats with the same reference.
pub trait DispatchService: Send + Sync {
    fn dispatch(&self, reference: &str, offer: &CrewOffer) -> Result<(), ServiceError>;
}

#[derive(Clone)]
pub struct Services {
    pub geocoding: Arc<dyn Geocoding>,
    pub roster: Arc<dyn Roster>,
    pub dispatch: Arc<dyn DispatchService>,
}

fn station_catalog() -> Vec<Station> {
    let station = |id: &str, name: &str, latitude: f64, longitude: f64| Station {
        id: id.to_string(),
        name: name.to_string(),
        latitude,
        longitude,
    };
    vec![
        station("ST-1", "Central", 52.370, 4.890),
        station("ST-2", "North", 52.400, 4.900),
        station("ST-3", "East", 52.360, 4.950),
        station("ST-4", "South", 52.330, 4.880),
        station("ST-5", "West", 52.370, 4.820),
        station("ST-6", "Airport", 52.310, 4.760),
        station("ST-7", "Harbour", 52.420, 4.800),
    ]
}

/// Fixed station lookup: the nearest `count` stations to the location.
pub fn nearest_stations(location: &Location, count: usize) -> Vec<Station> {
    let mut stations = station_catalog();
    let distance = |s: &Station| {
        (s.latitude - location.latitude).powi(2) + (s.longitude - location.longitude).powi(2)
    };
    stations.sort_by(|a, b| distance(a).total_cmp(&distance(b)).then_with(|| a.id.cmp(&b.id)));
    stations.truncate(count);
    stations
}

/// `alpha` always fails, `charlie` answers on its 2nd poll, `bravo` on its 4th.
#[derive(Default)]
pub struct FakeGeocoding {
    state: Mutex<GeocodingState>,
}

#[derive(Default)]
struct GeocodingState {
    open: HashSet<(String, String)>,
    polls: HashMap<(String, String), u32>,
    opened: Vec<(String, String)>,
    closed: Vec<(String, String)>,
}

impl FakeGeocoding {
    /// Requests that were opened and never closed (still billing).
    pub fn open_requests(&self) -> Vec<(String, String)> {
        let state = self.state.lock().expect("geocoding state");
        let mut open: Vec<_> = state.open.iter().cloned().collect();
        open.sort();
        open
    }

    pub fn opened_providers(&self) -> Vec<String> {
        let state = self.state.lock().expect("geocoding state");
        let mut providers: Vec<_> = state.opened.iter().map(|(p, _)| p.clone()).collect();
        providers.sort();
        providers.dedup();
        providers
    }
}

impl Geocoding for FakeGeocoding {
    fn open(&self, provider: &str, request_key: &str, _address: &str) -> Result<(), ServiceError> {
        let key = (provider.to_string(), request_key.to_string());
        let mut state = self.state.lock().expect("geocoding state");
        if state.open.insert(key.clone()) {
            state.opened.push(key);
        }
        Ok(())
    }

    fn poll(&self, provider: &str, request_key: &str) -> Result<Option<Location>, ServiceError> {
        let mut state = self.state.lock().expect("geocoding state");
        let polls = state
            .polls
            .entry((provider.to_string(), request_key.to_string()))
            .or_insert(0);
        *polls += 1;
        let (needed, latitude, longitude) = match provider {
            "charlie" => (2, 52.3702, 4.8952),
            "bravo" => (4, 52.3701, 4.8951),
            _ => return Err(ServiceError(format!("provider {provider} is unavailable"))),
        };
        if *polls < needed {
            return Ok(None);
        }
        Ok(Some(Location {
            latitude,
            longitude,
            formatted_address: "1 Example Street, Exampleville".to_string(),
        }))
    }

    fn close(&self, provider: &str, request_key: &str) {
        let key = (provider.to_string(), request_key.to_string());
        let mut state = self.state.lock().expect("geocoding state");
        if state.open.remove(&key) {
            state.closed.push(key);
        }
    }
}

/// Stations answer after a fixed number of polls: ST-1 1, ST-2 2, ST-3 3,
/// ST-4 4, ST-5 5, others 6.
#[derive(Default)]
pub struct FakeRoster {
    state: Mutex<RosterState>,
}

#[derive(Default)]
struct RosterState {
    held: HashSet<(String, String)>,
    polls: HashMap<(String, String), u32>,
    withdrawn: Vec<(String, String)>,
}

impl FakeRoster {
    /// Crews still held for an incident, by station.
    pub fn held_stations(&self) -> Vec<String> {
        let state = self.state.lock().expect("roster state");
        let mut held: Vec<_> = state.held.iter().map(|(s, _)| s.clone()).collect();
        held.sort();
        held
    }

    pub fn withdrawn_stations(&self) -> Vec<String> {
        let state = self.state.lock().expect("roster state");
        let mut withdrawn: Vec<_> = state.withdrawn.iter().map(|(s, _)| s.clone()).collect();
        withdrawn.sort();
        withdrawn.dedup();
        withdrawn
    }
}

impl Roster for FakeRoster {
    fn request_crew(&self, station_id: &str, reference: &str) -> Result<(), ServiceError> {
        let mut state = self.state.lock().expect("roster state");
        state.held.insert((station_id.to_string(), reference.to_string()));
        Ok(())
    }

    fn poll_crew(&self, station_id: &str, reference: &str) -> Result<Option<CrewOffer>, ServiceError> {
        let mut state = self.state.lock().expect("roster state");
        let key = (station_id.to_string(), reference.to_string());
        if !state.held.contains(&key) {
            return Err(ServiceError(format!("request {reference} was withdrawn")));
        }
        let polls = state.polls.entry(key).or_insert(0);
        *polls += 1;
        let needed = station_id
            .strip_prefix("ST-")
            .and_then(|n| n.parse::<u32>().ok())
            .map_or(6, |n| n.min(6));
        if *polls < needed {
            return Ok(None);
        }
        Ok(Some(CrewOffer {
            station_id: station_id.to_string(),
            crew_id: format!("{station_id}-crew-A"),
            eta_minutes: 4 + needed * 2,
        }))
    }

    fn withdraw(&self, station_id: &str, reference: &str) {
        let mut state = self.state.lock().expect("roster state");
        let key = (station_id.to_string(), reference.to_string());
        state.held.remove(&key);
        state.withdrawn.push(key);
    }
}

/// The first call per reference dispatches the crew and then reports a
/// timeout; repeats with the same reference are dropped and succeed.
#[derive(Default)]
pub struct FakeDispatchService {
    state: Mutex<DispatchState>,
}

#[derive(Default)]
struct DispatchState {
    dispatched: Vec<(String, CrewOffer)>,
    timed_out: HashSet<String>,
}

impl FakeDispatchService {
    pub fn dispatched(&self) -> Vec<(String, CrewOffer)> {
        self.state.lock().expect("dispatch state").dispatched.clone()
    }
}

impl DispatchService for FakeDispatchService {
    fn dispatch(&self, reference: &str, offer: &CrewOffer) -> Result<(), ServiceError> {
        let mut state = self.state.lock().expect("dispatch state");
        if !state.dispatched.iter().any(|(r, _)| r == reference) {
            state.dispatched.push((reference.to_string(), offer.clone()));
        }
        if state.timed_out.insert(reference.to_string()) {
            return Err(ServiceError(format!("dispatch of {reference} timed out")));
        }
        Ok(())
    }
}
