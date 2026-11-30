//! Business types that cross Dex boundaries. Field names are durable: open Flows decode them.

use serde::{Deserialize, Serialize};

pub use crate::dispatch_flow::Incident;

#[derive(Clone, Debug, PartialEq, Deserialize, Serialize)]
pub struct Location {
    pub latitude: f64,
    pub longitude: f64,
    /// Normalised address as the provider understood it.
    pub label: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize)]
pub struct Station {
    pub id: String,
    pub name: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize)]
pub struct CrewAnswer {
    pub crew_id: String,
    pub arrival_estimate_minutes: u32,
}

/// What a geocoding lookup step tells the location arbiter.
#[derive(Clone, Debug, PartialEq, Deserialize, Serialize)]
pub enum LocationOutcome {
    Found { provider: String, location: Location },
    GaveUp { provider: String },
}

/// What a station request step tells the crew arbiter.
#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize)]
pub enum StationOutcome {
    Answered { station: Station, answer: CrewAnswer },
    Unreachable { station: Station },
}

#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize)]
pub struct DispatchedCrew {
    pub station: Station,
    pub crew_id: String,
    pub arrival_estimate_minutes: u32,
    /// Idempotency reference sent to the dispatch service.
    pub reference: String,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum IncidentStatus {
    Locating,
    LocationUnavailable,
    RequestingCrews,
    CrewsUnavailable,
    Dispatching,
    DispatchNeedsAttention,
    Dispatched,
}

// ---- Step inputs -------------------------------------------------------------------------

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct LookupRequest {
    pub incident: Incident,
    pub provider: String,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct LocatedIncident {
    pub incident: Incident,
    pub location: Location,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct StationRequest {
    pub incident: Incident,
    pub station: Station,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct CrewSearch {
    pub incident: Incident,
    pub location: Location,
    pub stations: Vec<Station>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct DispatchOrder {
    pub incident: Incident,
    pub location: Location,
    pub crews: Vec<CrewAssignment>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct CrewAssignment {
    pub station: Station,
    pub answer: CrewAnswer,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct Withdrawal {
    pub stations: Vec<Station>,
}

/// Flow completion output.
#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize)]
pub struct DispatchSummary {
    pub incident_number: String,
    pub crews: Vec<DispatchedCrew>,
}

/// Everything a dispatcher needs to see, read from committed Attributes.
#[derive(Clone, Debug, PartialEq, Deserialize, Serialize)]
pub struct IncidentState {
    pub incident: Option<Incident>,
    pub status: Option<IncidentStatus>,
    pub location: Option<Location>,
    pub location_provider: Option<String>,
    pub dispatched_crews: Vec<DispatchedCrew>,
    pub unwithdrawn_stations: Vec<Station>,
}
