use std::{thread, time::Duration};

use dex_sdk::{Client, RpcInvokeOptions, SdkError, StartFlowOptions};
use serde::Serialize;
use sha2::{Digest, Sha256};

use crate::{
    flow::{
        COLLECTION, COLOR_CORRECTION, Collection, DigitizationFlow, OCR, Progress, REQUEST_STOP,
        STOP_REQUESTED,
    },
    services::Error,
};

fn flow_id(collection_id: &str) -> String {
    format!("archive-{:x}", Sha256::digest(collection_id.as_bytes()))
}

#[derive(Serialize)]
pub struct Started {
    flow_id: String,
    run_id: String,
}

pub fn start(client: &Client, collection_id: String, box_count: u16) -> Result<Started, Error> {
    if collection_id.trim().is_empty() || !(1..=2000).contains(&box_count) {
        return Err(
            "Start requires a nonempty collection ID and a box count from 1 to 2000".into(),
        );
    }
    let flow_id = flow_id(&collection_id);
    let collection = Collection {
        collection_id,
        box_count,
    };
    let options = StartFlowOptions::new()
        .request_id(format!("start-{box_count}"))
        .ignore_already_started(true)
        .initial_attribute(&COLLECTION, collection.clone())
        .initial_attribute(&OCR, Progress::default())
        .initial_attribute(&COLOR_CORRECTION, Progress::default())
        .initial_attribute(&STOP_REQUESTED, false);
    let run_id = client.start_flow_with_options(
        &DigitizationFlow::default(),
        &flow_id,
        collection,
        options,
    )?;
    Ok(Started { flow_id, run_id })
}

#[derive(Serialize)]
#[serde(rename_all = "snake_case")]
pub enum StopOutcome {
    Requested,
    AlreadyFinished,
}

pub fn stop(client: &Client, collection_id: &str) -> Result<StopOutcome, Error> {
    let id = flow_id(collection_id);
    let mut delay = Duration::from_millis(25);
    loop {
        match client.invoke_rpc_without_input_with_options(
            &id,
            REQUEST_STOP,
            RpcInvokeOptions::new().request_id("request-stop"),
        ) {
            Ok(()) => return Ok(StopOutcome::Requested),
            Err(SdkError::RpcLockConflict { .. }) if delay <= Duration::from_millis(800) => {
                thread::sleep(delay);
                delay *= 2;
            }
            Err(
                error @ (SdkError::FlowClosing { .. } | SdkError::FlowNotActiveOrNotFound { .. }),
            ) => {
                let current = status(client, collection_id)?;
                if current.stop_requested {
                    return Ok(StopOutcome::Requested);
                }
                if current.finished {
                    return Ok(StopOutcome::AlreadyFinished);
                }
                return Err(error.into());
            }
            Err(error) => return Err(error.into()),
        }
    }
}

#[derive(Serialize)]
pub struct Status {
    flow_id: String,
    collection_id: String,
    box_count: u16,
    stop_requested: bool,
    finished: bool,
    ocr: Progress,
    color_correction: Progress,
}

pub fn status(client: &Client, collection_id: &str) -> Result<Status, Error> {
    let flow_id = flow_id(collection_id);
    let (collection, ocr, color_correction, stop_requested) = client.get_attributes(
        &flow_id,
        (&*COLLECTION, &*OCR, &*COLOR_CORRECTION, &*STOP_REQUESTED),
    )?;
    let (Some(collection), Some(ocr), Some(color_correction), Some(stop_requested)) =
        (collection, ocr, color_correction, stop_requested)
    else {
        return Err("Digitization is missing required state".into());
    };
    Ok(Status {
        flow_id,
        collection_id: collection.collection_id,
        box_count: collection.box_count,
        stop_requested,
        finished: ocr.finished && color_correction.finished,
        ocr,
        color_correction,
    })
}
