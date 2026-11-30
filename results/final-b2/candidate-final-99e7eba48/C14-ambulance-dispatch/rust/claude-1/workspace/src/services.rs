//! External services. The traits are what the Flow depends on; the `Fixed*` types are the
//! stand-ins that return fixed results and never touch a network.

use std::collections::HashSet;
use std::fmt;
use std::sync::{Arc, Mutex};

use crate::domain::{CrewAnswer, Location, Station};

#[derive(Debug, Clone)]
pub struct ServiceError(pub String);

impl fmt::Display for ServiceError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{}", self.0)
    }
}
impl std::error::Error for ServiceError {}

pub type ServiceResult<T> = Result<T, ServiceError>;

/// A geocoding provider. A request is billed from `open` until `close`.
pub trait GeocodingProvider: Send + Sync {
    fn name(&self) -> &str;
    /// Opens (or re-attaches to) the request identified by `key`.
    fn open(&self, key: &str, address: &str) -> ServiceResult<()>;
    /// `polls` counts earlier polls of this attempt. `Ok(None)` means not answered yet.
    fn poll(&self, key: &str, polls: u32) -> ServiceResult<Option<Location>>;
    /// Ends the request so billing stops. Idempotent.
    fn close(&self, key: &str) -> ServiceResult<()>;
}

/// Station lookup plus the stations' rostering systems.
pub trait CrewRoster: Send + Sync {
    /// The `count` stations nearest to the location, nearest first.
    fn nearest_stations(&self, location: &Location, count: usize) -> ServiceResult<Vec<Station>>;
    fn request_crew(&self, key: &str, station: &Station) -> ServiceResult<()>;
    fn poll_crew(&self, key: &str, station: &Station, polls: u32) -> ServiceResult<Option<CrewAnswer>>;
    /// Withdraws the request so the crew stays free. Idempotent.
    fn withdraw(&self, key: &str) -> ServiceResult<()>;
}

pub trait DispatchService: Send + Sync {
    /// Dispatches a crew. Repeats with the same `reference` are dropped. May return a timeout
    /// error after the crew has in fact been dispatched.
    fn dispatch(&self, reference: &str, crew_id: &str, incident_number: &str, location: &Location) -> ServiceResult<()>;
}

#[derive(Clone)]
pub struct Services {
    pub atlas: Arc<dyn GeocodingProvider>,
    pub meridian: Arc<dyn GeocodingProvider>,
    pub compass: Arc<dyn GeocodingProvider>,
    pub roster: Arc<dyn CrewRoster>,
    pub dispatch: Arc<dyn DispatchService>,
}

impl Services {
    pub fn fixed() -> Self {
        Self {
            atlas: Arc::new(FixedGeocoder::answering("atlas", 3, 52.3702, 4.8952)),
            meridian: Arc::new(FixedGeocoder::answering("meridian", 2, 52.3703, 4.8951)),
            compass: Arc::new(FixedGeocoder::failing("compass")),
            roster: Arc::new(FixedCrewRoster::default()),
            dispatch: Arc::new(FixedDispatchService::new(true)),
        }
    }
}

// ---- Fixed stand-ins ----------------------------------------------------------------------

pub struct FixedGeocoder {
    name: &'static str,
    /// `None` means every poll fails.
    answer_after_polls: Option<u32>,
    latitude: f64,
    longitude: f64,
    closed: Mutex<Vec<String>>,
}

impl FixedGeocoder {
    pub fn answering(name: &'static str, after_polls: u32, latitude: f64, longitude: f64) -> Self {
        Self { name, answer_after_polls: Some(after_polls), latitude, longitude, closed: Mutex::default() }
    }
    pub fn failing(name: &'static str) -> Self {
        Self { name, answer_after_polls: None, latitude: 0.0, longitude: 0.0, closed: Mutex::default() }
    }
    /// Keys of requests that were closed, in order.
    pub fn closed_requests(&self) -> Vec<String> {
        self.closed.lock().expect("lock").clone()
    }
}

impl GeocodingProvider for FixedGeocoder {
    fn name(&self) -> &str {
        self.name
    }
    fn open(&self, _key: &str, _address: &str) -> ServiceResult<()> {
        Ok(())
    }
    fn poll(&self, _key: &str, polls: u32) -> ServiceResult<Option<Location>> {
        match self.answer_after_polls {
            None => Err(ServiceError(format!("{} is unavailable", self.name))),
            Some(after) if polls >= after => Ok(Some(Location {
                latitude: self.latitude,
                longitude: self.longitude,
                label: format!("Dam 1, Amsterdam ({})", self.name),
            })),
            Some(_) => Ok(None),
        }
    }
    fn close(&self, key: &str) -> ServiceResult<()> {
        self.closed.lock().expect("lock").push(key.to_string());
        Ok(())
    }
}

/// Five fixed stations; station N answers after N polls.
#[derive(Default)]
pub struct FixedCrewRoster {
    withdrawn: Mutex<Vec<String>>,
}

impl FixedCrewRoster {
    pub fn withdrawn_requests(&self) -> Vec<String> {
        self.withdrawn.lock().expect("lock").clone()
    }
}

fn station_number(station: &Station) -> u32 {
    station.id.trim_start_matches("station-").parse().unwrap_or(1)
}

impl CrewRoster for FixedCrewRoster {
    fn nearest_stations(&self, _location: &Location, count: usize) -> ServiceResult<Vec<Station>> {
        Ok((1..=count as u32)
            .map(|n| Station { id: format!("station-{n}"), name: format!("Ambulance station {n}") })
            .collect())
    }
    fn request_crew(&self, _key: &str, _station: &Station) -> ServiceResult<()> {
        Ok(())
    }
    fn poll_crew(&self, _key: &str, station: &Station, polls: u32) -> ServiceResult<Option<CrewAnswer>> {
        let n = station_number(station);
        if polls >= n {
            Ok(Some(CrewAnswer { crew_id: format!("crew-{n}"), arrival_estimate_minutes: 4 + 2 * n }))
        } else {
            Ok(None)
        }
    }
    fn withdraw(&self, key: &str) -> ServiceResult<()> {
        self.withdrawn.lock().expect("lock").push(key.to_string());
        Ok(())
    }
}

/// Drops repeated references. With `timeout_after_first_dispatch`, the first call for each
/// reference dispatches the crew and then reports a timeout, like a real service might.
pub struct FixedDispatchService {
    timeout_after_first_dispatch: bool,
    state: Mutex<DispatchState>,
}

#[derive(Default)]
struct DispatchState {
    seen: HashSet<String>,
    dispatched_crews: Vec<String>,
    calls: u32,
}

impl FixedDispatchService {
    pub fn new(timeout_after_first_dispatch: bool) -> Self {
        Self { timeout_after_first_dispatch, state: Mutex::default() }
    }
    /// Crews actually dispatched (repeats of a reference are not counted).
    pub fn dispatched_crews(&self) -> Vec<String> {
        self.state.lock().expect("lock").dispatched_crews.clone()
    }
    pub fn call_count(&self) -> u32 {
        self.state.lock().expect("lock").calls
    }
}

impl DispatchService for FixedDispatchService {
    fn dispatch(&self, reference: &str, crew_id: &str, _incident_number: &str, _location: &Location) -> ServiceResult<()> {
        let mut state = self.state.lock().expect("lock");
        state.calls += 1;
        if state.seen.insert(reference.to_string()) {
            state.dispatched_crews.push(crew_id.to_string());
            if self.timeout_after_first_dispatch {
                return Err(ServiceError("dispatch service timed out".into()));
            }
        }
        Ok(())
    }
}
