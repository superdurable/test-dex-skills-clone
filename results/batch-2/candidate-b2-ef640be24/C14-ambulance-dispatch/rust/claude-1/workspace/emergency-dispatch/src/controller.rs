//! The minimal controller: starts an incident, reads what dispatchers need.

use std::sync::Arc;
use std::time::Duration;

use dex_sdk::{Client, FlowStatus, SdkError, SdkResult, StartFlowOptions, IdReusePolicy};
use serde::Serialize;

use crate::flow::{
    CANDIDATE_STATIONS, DISPATCHED_CREWS, DispatchedCrew, FAILED_PROVIDERS, INCIDENT_ADDRESS,
    INCIDENT_STATUS, IncidentDispatchFlow, IncidentRequest, LOCATION, LOCATION_PROVIDER,
    INCIDENT_TIMEOUT,
};
use crate::services::{Location, Services, Station};

/// What a dispatcher sees about one incident.
#[derive(Clone, Debug, Serialize)]
pub struct IncidentView {
    pub incident_number: String,
    pub status: String,
    pub address: Option<String>,
    /// The location used for dispatch.
    pub location: Option<Location>,
    /// The provider that found it.
    pub location_provider: Option<String>,
    pub failed_providers: Vec<String>,
    pub candidate_stations: Vec<Station>,
    /// The crews that were dispatched.
    pub dispatched_crews: Vec<DispatchedCrew>,
}

pub struct IncidentController {
    client: Arc<Client>,
    flow: IncidentDispatchFlow,
}

pub fn incident_flow_id(incident_number: &str) -> String {
    format!("incident-{incident_number}")
}

impl IncidentController {
    pub fn new(client: Arc<Client>, services: Services) -> Self {
        Self { client, flow: IncidentDispatchFlow::new(services) }
    }

    /// User action: report an incident. Repeating the call with the same
    /// incident number returns the same run and starts nothing new.
    pub fn report_incident(&self, incident_number: &str, address: &str) -> SdkResult<String> {
        let request = IncidentRequest {
            incident_number: incident_number.to_string(),
            address: address.to_string(),
        };
        let options = StartFlowOptions::new()
            .request_id(format!("report-incident-{incident_number}"))
            .ignore_already_started(true)
            .id_reuse_policy(IdReusePolicy::Disallow)
            .timeout(INCIDENT_TIMEOUT);
        self.client.start_flow_with_options(
            &self.flow,
            &incident_flow_id(incident_number),
            request,
            options,
        )
    }

    /// Dispatcher view: location used, provider, and dispatched crews.
    pub fn read_incident(&self, incident_number: &str) -> SdkResult<Option<IncidentView>> {
        let flow_id = incident_flow_id(incident_number);
        let read = self.client.get_attributes(
            &flow_id,
            (
                &INCIDENT_STATUS,
                &INCIDENT_ADDRESS,
                &LOCATION,
                &LOCATION_PROVIDER,
                &FAILED_PROVIDERS,
                &CANDIDATE_STATIONS,
                &DISPATCHED_CREWS,
            ),
        );
        match read {
            Ok((status, address, location, provider, failed, stations, crews)) => {
                Ok(Some(IncidentView {
                    incident_number: incident_number.to_string(),
                    status: status.unwrap_or_else(|| "starting".to_string()),
                    address,
                    location,
                    location_provider: provider,
                    failed_providers: failed.unwrap_or_default(),
                    candidate_stations: stations.unwrap_or_default(),
                    dispatched_crews: crews.unwrap_or_default(),
                }))
            }
            Err(SdkError::FlowNotFound { .. }) => Ok(None),
            Err(error) => Err(error),
        }
    }

    /// Waits for the run to close and returns its terminal status.
    pub fn wait_until_closed(&self, incident_number: &str, timeout: Duration) -> SdkResult<FlowStatus> {
        let result = self
            .client
            .wait_for_flow_with_timeout(&incident_flow_id(incident_number), timeout)?;
        Ok(result.status())
    }
}
