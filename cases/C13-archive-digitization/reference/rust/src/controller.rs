//! A minimal controller: start a digitization, stop it, and read each kind's progress.

use std::sync::Arc;

use dex_sdk::{BlobCache, BlobCacheConfig, Client, ClientOptions, Registry, SdkError, SdkResult};
use serde::{Deserialize, Serialize};

use crate::flow::{
    ArchiveDigitizationFlow, DigitizationRequest, CLEANUP_BOXES_DONE, CLEANUP_STOPPED_EARLY,
    OCR_BOXES_DONE, OCR_STOPPED_EARLY, STOP_DIGITIZATION,
};
use crate::services::{FakeColorCorrectionService, FakeOcrService};

pub fn digitization_flow_id(collection_id: &str) -> String {
    format!("digitize-{collection_id}")
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct KindProgress {
    pub boxes_done: u32,
    pub stopped_early: bool,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DigitizationProgress {
    pub text_recognition: KindProgress,
    pub image_clean_up: KindProgress,
}

pub struct ArchiveDigitizationController {
    client: Client,
    flow: ArchiveDigitizationFlow,
}

impl ArchiveDigitizationController {
    pub fn new(client: Client, flow: ArchiveDigitizationFlow) -> Self {
        Self { client, flow }
    }

    /// Starts one digitization per collection; starting it again starts nothing new.
    pub fn start_digitization(&self, request: DigitizationRequest) -> SdkResult<String> {
        let flow_id = digitization_flow_id(&request.collection_id);
        match self.client.start_flow(&self.flow, &flow_id, request) {
            Ok(_) | Err(SdkError::FlowAlreadyStarted { .. }) => Ok(flow_id),
            Err(error) => Err(error),
        }
    }

    /// The archivist's stop: each kind finishes its current box and starts no other.
    pub fn stop_digitization(&self, collection_id: &str) -> SdkResult<()> {
        self.client
            .invoke_rpc(&digitization_flow_id(collection_id), STOP_DIGITIZATION, ())
    }

    /// Reads how many boxes each kind has done and whether it stopped early.
    pub fn read_progress(&self, collection_id: &str) -> SdkResult<DigitizationProgress> {
        let (ocr_done, ocr_stopped, cleanup_done, cleanup_stopped) = self.client.get_attributes(
            &digitization_flow_id(collection_id),
            (
                &*OCR_BOXES_DONE,
                &*OCR_STOPPED_EARLY,
                &*CLEANUP_BOXES_DONE,
                &*CLEANUP_STOPPED_EARLY,
            ),
        )?;
        Ok(DigitizationProgress {
            text_recognition: KindProgress {
                boxes_done: ocr_done.unwrap_or(0),
                stopped_early: ocr_stopped.unwrap_or(false),
            },
            image_clean_up: KindProgress {
                boxes_done: cleanup_done.unwrap_or(0),
                stopped_early: cleanup_stopped.unwrap_or(false),
            },
        })
    }
}

pub fn new_archive_digitization_controller(
    server_address: &str,
) -> Result<ArchiveDigitizationController, Box<dyn std::error::Error>> {
    let new_flow = || ArchiveDigitizationFlow::new(FakeOcrService, FakeColorCorrectionService);
    let registry = Registry::new().register(new_flow())?;
    let cache = Arc::new(BlobCache::open(BlobCacheConfig::new(
        ".dex-blob-cache/archive-digitization",
        1 << 28,
        0,
    )?)?);
    let client = Client::new(
        registry,
        cache,
        ClientOptions::new().server_address(server_address),
    );
    Ok(ArchiveDigitizationController::new(client, new_flow()))
}
