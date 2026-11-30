//! A minimal controller: start one dispatch per incident and read what dispatchers see.

use std::sync::Arc;

use dex_sdk::{BlobCache, BlobCacheConfig, Client, ClientOptions, Registry, SdkError, SdkResult};

use crate::dispatch_services::Location;
use crate::flow::{
    AmbulanceDispatchFlow, DispatchedCrew, IncidentReport, DISPATCHED_CREWS, INCIDENT_LOCATION,
    LOCATION_PROVIDER,
};

pub fn incident_flow_id(incident_number: &str) -> String {
    format!("incident-{incident_number}")
}

#[derive(Clone, Debug)]
pub struct IncidentDispatchView {
    pub location: Option<Location>,
    pub location_provider: Option<String>,
    pub dispatched_crews: Vec<DispatchedCrew>,
}

pub struct AmbulanceDispatchController {
    client: Client,
    flow: AmbulanceDispatchFlow,
}

impl AmbulanceDispatchController {
    pub fn new(client: Client, flow: AmbulanceDispatchFlow) -> Self {
        Self { client, flow }
    }

    /// Starts one dispatch per incident; reporting the same incident again starts nothing new.
    pub fn report_incident(&self, incident: IncidentReport) -> SdkResult<String> {
        let flow_id = incident_flow_id(&incident.incident_number);
        match self.client.start_flow(&self.flow, &flow_id, incident) {
            Ok(_) | Err(SdkError::FlowAlreadyStarted { .. }) => Ok(flow_id),
            Err(error) => Err(error),
        }
    }

    /// Reads the location used, the provider that found it, and the dispatched crews.
    pub fn read_dispatch(&self, incident_number: &str) -> SdkResult<IncidentDispatchView> {
        let (location, location_provider, dispatched_crews) = self.client.get_attributes(
            &incident_flow_id(incident_number),
            (&*INCIDENT_LOCATION, &*LOCATION_PROVIDER, &*DISPATCHED_CREWS),
        )?;
        Ok(IncidentDispatchView {
            location,
            location_provider,
            dispatched_crews: dispatched_crews.unwrap_or_default(),
        })
    }
}

pub fn new_ambulance_dispatch_controller(
    server_address: &str,
) -> Result<AmbulanceDispatchController, Box<dyn std::error::Error>> {
    let registry = Registry::new().register(AmbulanceDispatchFlow::default())?;
    let cache = Arc::new(BlobCache::open(BlobCacheConfig::new(
        ".dex-blob-cache/ambulance-dispatch",
        1 << 28,
        0,
    )?)?);
    let client = Client::new(
        registry,
        cache,
        ClientOptions::new().server_address(server_address),
    );
    Ok(AmbulanceDispatchController::new(
        client,
        AmbulanceDispatchFlow::default(),
    ))
}
