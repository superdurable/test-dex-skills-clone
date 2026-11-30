use std::thread;
use std::time::{Duration, Instant};

use anyhow::{Context, Result, ensure};
use dex_sdk::{Client, RpcInvokeOptions, SdkError, StartFlowOptions};
use sha2::{Digest, Sha256};

use crate::flow::{
    EndReason, PHONE, PrescriptionRefillReminders, RECORD_REFILL, RECORD_STOP, ReminderStatus,
    STATUS,
};

pub fn start(client: &Client, fill_id: &str, phone: String, time: String) -> Result<String> {
    ensure!(!phone.trim().is_empty(), "phone number is required");
    let payload = serde_json::to_vec(&(&phone, &time))?;
    let request_id = format!("start-{:x}", Sha256::digest(payload));
    let run_id = client.start_flow_with_options(
        &PrescriptionRefillReminders::new(None),
        fill_id,
        time,
        StartFlowOptions::new()
            .request_id(request_id)
            .ignore_already_started(true)
            .timeout(Duration::ZERO)
            .initial_attribute(&STATUS, ReminderStatus::default())
            .initial_attribute(&PHONE, phone),
    )?;
    Ok(run_id)
}

pub fn status(client: &Client, fill_id: &str) -> Result<ReminderStatus> {
    client
        .get_attributes(fill_id, (&STATUS,))?
        .0
        .context("run has no prescription reminder state")
}

pub fn end(client: &Client, fill_id: &str, reason: EndReason) -> Result<EndReason> {
    let (rpc, request_id) = match reason {
        EndReason::Refilled => (RECORD_REFILL, "end-refilled"),
        EndReason::Stop => (RECORD_STOP, "end-stop"),
    };
    let deadline = Instant::now() + Duration::from_secs(50);
    loop {
        let response = client.invoke_rpc_without_input_with_options(
            fill_id,
            rpc,
            RpcInvokeOptions::new().request_id(request_id),
        );
        match response {
            Ok(reason) => return Ok(reason),
            Err(SdkError::RpcLockConflict { .. }) if Instant::now() < deadline => {
                thread::sleep(Duration::from_millis(100));
            }
            Err(
                error @ (SdkError::FlowNotActiveOrNotFound { .. } | SdkError::FlowClosing { .. }),
            ) => {
                return status(client, fill_id)?
                    .ended_by
                    .ok_or_else(|| error.into());
            }
            Err(error) => return Err(error.into()),
        }
    }
}
