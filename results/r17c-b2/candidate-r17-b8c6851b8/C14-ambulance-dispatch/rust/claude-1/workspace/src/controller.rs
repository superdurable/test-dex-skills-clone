//! Minimal controller: starts an incident, and reads its state for dispatchers.
use crate::flow::*;
use dex_sdk::*;
use serde::Serialize;
use std::time::Duration;

#[derive(Debug, Serialize)]
pub struct IncidentState {
    pub incident_number: String,
    pub flow_status: String,
    #[serde(flatten)]
    pub view: IncidentView,
}

/// User action: report an incident. Idempotent per incident number.
pub fn start_incident(client: &Client, incident_number: &str, address: &str) -> SdkResult<String> {
    client.start_flow_with_options(
        &IncidentFlow::default(),
        incident_number,
        IncidentRequest { incident_number: incident_number.into(), address: address.into() },
        StartFlowOptions::new()
            .request_id(format!("start-incident-{incident_number}"))
            .ignore_already_started(true)
            .timeout(Duration::from_secs(3 * 3600))
            .timeout_policy(FlowTimeoutPolicy::Fail),
    )
}

/// Reads location, finding provider, answered and dispatched crews.
pub fn get_state(client: &Client, incident_number: &str) -> SdkResult<IncidentState> {
    let (status, location, crews, dispatch) =
        client.get_attributes(incident_number, (&STATUS, &LOCATION, &CREW_STATE, &DISPATCH_STATE))?;
    let flow_status = format!("{:?}", client.describe_flow(incident_number)?.status);
    Ok(IncidentState {
        incident_number: incident_number.into(),
        flow_status,
        view: IncidentView {
            status: status.unwrap_or_else(|| "new".into()),
            location,
            crew_answers: crews.unwrap_or_default().answers,
            dispatched_crews: dispatch.unwrap_or_default().dispatched,
        },
    })
}

/// Blocks until the incident's Flow closes (or the timeout passes) and returns its state.
pub fn wait_for_close(client: &Client, incident_number: &str, timeout: Duration) -> SdkResult<IncidentState> {
    let _ = client.wait_for_flow_with_timeout(incident_number, timeout);
    get_state(client, incident_number)
}
