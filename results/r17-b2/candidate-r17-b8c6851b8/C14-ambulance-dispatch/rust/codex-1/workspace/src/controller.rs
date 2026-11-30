use std::time::Duration;

use anyhow::{Result, ensure};
use dex_sdk::{Client, FlowStatus, StartFlowOptions, WaitForFlowOptions};
use serde_json::{Value, json};

use crate::flow::{
    AmbulanceDispatch, CREW_SLOTS, DISPATCHES, INCIDENT, Incident, LOCATION, SELECTED_CREWS,
    STATIONS, identity_hash,
};

fn flow_id(incident_number: &str) -> String {
    format!("ambulance-{}", identity_hash(&[incident_number]))
}

pub fn start(client: &Client, flow: &AmbulanceDispatch, incident: Incident) -> Result<Value> {
    ensure!(
        !incident.incident_number.trim().is_empty(),
        "incident number is required"
    );
    ensure!(
        !incident.address.trim().is_empty(),
        "caller address is required"
    );

    let flow_id = flow_id(&incident.incident_number);
    let request_id = identity_hash(&[&incident.incident_number, &incident.address]);
    let options = StartFlowOptions::new()
        .request_id(request_id)
        .ignore_already_started(true)
        .initial_attribute(&INCIDENT, incident.clone());
    let run_id = client.start_flow_with_options(flow, &flow_id, incident, options)?;
    Ok(json!({ "flow_id": flow_id, "run_id": run_id }))
}

pub fn state(client: &Client, incident_number: &str, wait: Option<Duration>) -> Result<Value> {
    let flow_id = flow_id(incident_number);
    let info = client.describe_flow(&flow_id)?;
    let terminal = wait
        .or_else(|| (info.status != FlowStatus::Running).then_some(Duration::from_secs(5)))
        .map(|timeout| {
            client.wait_for_flow_with_options(
                &flow_id,
                WaitForFlowOptions::new()
                    .run_id(&info.run_id)
                    .timeout(timeout),
            )
        })
        .transpose()?;
    let status = terminal
        .as_ref()
        .map_or(info.status, |result| result.status());
    let (incident, location, stations, selected, first, second) = client.get_flow_run_attributes(
        &flow_id,
        &info.run_id,
        (
            &INCIDENT,
            &LOCATION,
            &STATIONS,
            &SELECTED_CREWS,
            &DISPATCHES.instance(CREW_SLOTS[0]),
            &DISPATCHES.instance(CREW_SLOTS[1]),
        ),
    )?;
    let crews: Vec<_> = selected
        .into_iter()
        .flatten()
        .zip([first, second])
        .map(|(crew, dispatch)| json!({ "crew": crew, "dispatch": dispatch }))
        .collect();

    Ok(json!({
        "flow_id": flow_id,
        "run_id": info.run_id,
        "status": format!("{status:?}").to_ascii_lowercase(),
        "error": terminal.as_ref().and_then(|result| result.error_message()),
        "incident": incident,
        "location": location,
        "nearest_stations": stations,
        "crews": crews,
    }))
}
