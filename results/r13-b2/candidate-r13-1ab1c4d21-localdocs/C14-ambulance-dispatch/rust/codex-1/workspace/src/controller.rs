use std::time::Duration;

use dex_sdk::{Client, StartFlowOptions};
use serde_json::json;

use crate::{
    AppResult, digest,
    flow::{
        AmbulanceIncident, FAILURE, INCIDENT, Incident, LOCATION, PHASE, Phase, RECEIPTS,
        SELECTED_CREWS, receipt_slot,
    },
};

pub enum Command {
    Worker,
    Start(Incident),
    State(String),
    Wait(String, Duration),
}

pub const USAGE: &str = "Usage:
  ambulance-dispatch worker
  ambulance-dispatch start <incident-number> <address>
  ambulance-dispatch state <incident-number>
  ambulance-dispatch wait <incident-number> [seconds]";

impl Command {
    pub fn parse(args: &[String]) -> AppResult<Self> {
        let command = match args {
            [action] if action == "worker" => Self::Worker,
            [action, number, address]
                if action == "start" && !number.trim().is_empty() && !address.trim().is_empty() =>
            {
                Self::Start(Incident {
                    incident_number: number.clone(),
                    address: address.clone(),
                })
            }
            [action, number] if action == "state" => Self::State(number.clone()),
            [action, number] if action == "wait" => {
                Self::Wait(number.clone(), Duration::from_secs(1_200))
            }
            [action, number, seconds] if action == "wait" => {
                let seconds: u64 = seconds.parse()?;
                if seconds == 0 {
                    return Err("wait requires a positive number of seconds".into());
                }
                Self::Wait(number.clone(), Duration::from_secs(seconds))
            }
            _ => return Err(USAGE.into()),
        };
        Ok(command)
    }

    pub fn run(self, client: &Client, flow: &AmbulanceIncident) -> AppResult<()> {
        match self {
            Self::Start(incident) => {
                let flow_id = flow_id(&incident.incident_number);
                let request_id = digest(&[&incident.incident_number, &incident.address]);
                let options = StartFlowOptions::new()
                    .request_id(request_id)
                    .ignore_already_started(true)
                    .initial_attribute(&INCIDENT, incident.clone())
                    .initial_attribute(&PHASE, Phase::Locating);
                let run_id = client.start_flow_with_options(flow, &flow_id, incident, options)?;
                print_json(json!({ "flow_id": flow_id, "run_id": run_id }))
            }
            Self::State(number) => print_state(client, &flow_id(&number)),
            Self::Wait(number, timeout) => {
                let flow_id = flow_id(&number);
                client.wait_for_flow_with_timeout(&flow_id, timeout)?;
                print_state(client, &flow_id)
            }
            Self::Worker => unreachable!("the worker has its own lifecycle"),
        }
    }
}

fn flow_id(incident_number: &str) -> String {
    format!("ambulance-{}", digest(&[incident_number]))
}

fn print_state(client: &Client, flow_id: &str) -> AppResult<()> {
    let info = client.describe_flow(flow_id)?;
    let (incident, phase, location, selected, first, second, failure) = client.get_attributes(
        flow_id,
        (
            &INCIDENT,
            &PHASE,
            &LOCATION,
            &SELECTED_CREWS,
            &RECEIPTS.instance(receipt_slot(0)),
            &RECEIPTS.instance(receipt_slot(1)),
            &FAILURE,
        ),
    )?;
    let confirmed: Vec<_> = [first, second].into_iter().flatten().collect();
    print_json(json!({
        "flow_id": info.flow_id,
        "run_id": info.run_id,
        "status": format!("{:?}", info.status).to_ascii_lowercase(),
        "incident": incident,
        "phase": phase,
        "location": location,
        "selected_crews": selected,
        "dispatched_crews": confirmed,
        "failure": failure,
    }))
}

fn print_json(value: serde_json::Value) -> AppResult<()> {
    println!("{}", serde_json::to_string_pretty(&value)?);
    Ok(())
}
