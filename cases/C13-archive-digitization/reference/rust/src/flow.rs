//! ArchiveDigitizationFlow: OCR and image clean-up run side by side, box by box, until done or stopped.

use std::sync::LazyLock;
use std::time::Duration;

use dex_sdk::{
    Attribute, Context, Flow, HandlerResult, PersistenceSchema, RetryPolicy, Rpc, RpcList, Step,
    StepDecision, StepList, StepMovement, StepOptions, Timer, Wait,
};
use serde::{Deserialize, Serialize};

use crate::services::{FakeColorCorrectionService, FakeOcrService};

pub const STOP_DIGITIZATION: Rpc<(), ()> = Rpc::new("StopDigitization");

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DigitizationRequest {
    pub collection_id: String,
    pub box_count: u32,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BoxPosition {
    pub collection_id: String,
    pub box_count: u32,
    pub box_number: u32,
}

// Written only by the stop RPC; each kind reads it before its next box.
pub static STOP_REQUESTED: LazyLock<Attribute<bool>> =
    LazyLock::new(|| Attribute::new("stop-requested"));
// Each kind writes only its own two Attributes, so the kinds never contend.
pub static OCR_BOXES_DONE: LazyLock<Attribute<u32>> =
    LazyLock::new(|| Attribute::new("ocr-boxes-done"));
pub static OCR_STOPPED_EARLY: LazyLock<Attribute<bool>> =
    LazyLock::new(|| Attribute::new("ocr-stopped-early"));
pub static CLEANUP_BOXES_DONE: LazyLock<Attribute<u32>> =
    LazyLock::new(|| Attribute::new("cleanup-boxes-done"));
pub static CLEANUP_STOPPED_EARLY: LazyLock<Attribute<bool>> =
    LazyLock::new(|| Attribute::new("cleanup-stopped-early"));

// The service asks for a 1-minute pause between two boxes of one customer.
const PAUSE_BETWEEN_BOXES: Duration = Duration::from_secs(60);
/// Longer than the slowest healthy box and shorter than the 30-minute method timeout.
const BOX_CALL_TIMEOUT: Duration = Duration::from_secs(25 * 60);

/// A box takes 5 to 20 minutes and the service call is silent meanwhile.
fn box_step_options() -> StepOptions<BoxPosition> {
    StepOptions::new()
        .execute_method_timeout(Duration::from_secs(30 * 60))
        .heartbeat_timeout(Duration::from_secs(30 * 60))
        .execute_retry(
            RetryPolicy::new()
                .initial_interval(Duration::from_secs(60))
                .maximum_interval(Duration::from_secs(10 * 60))
                .maximum_attempts(3)
                .total_duration(Duration::from_secs(2 * 60 * 60)),
        )
}

#[derive(Default)]
pub struct ArchiveDigitizationFlow {
    start_digitization: StartDigitization,
    recognize_text_box: RecognizeTextBox,
    clean_up_images_box: CleanUpImagesBox,
}

impl ArchiveDigitizationFlow {
    pub fn new(ocr: FakeOcrService, color_correction: FakeColorCorrectionService) -> Self {
        Self {
            start_digitization: StartDigitization,
            recognize_text_box: RecognizeTextBox { ocr },
            clean_up_images_box: CleanUpImagesBox { color_correction },
        }
    }

    /// Records the archivist's stop request; running boxes finish and no new box starts.
    fn stop_digitization(&self, context: &mut Context) -> HandlerResult<()> {
        STOP_REQUESTED.set(context, true)
    }
}

impl Flow for ArchiveDigitizationFlow {
    type StartInput = DigitizationRequest;

    fn steps(&self) -> StepList<'_, Self::StartInput> {
        StepList::start(&self.start_digitization)
            .and(&self.recognize_text_box)
            .and(&self.clean_up_images_box)
    }

    fn persistence(&self) -> PersistenceSchema {
        PersistenceSchema::new()
            .attribute(&STOP_REQUESTED)
            .attribute(&OCR_BOXES_DONE)
            .attribute(&OCR_STOPPED_EARLY)
            .attribute(&CLEANUP_BOXES_DONE)
            .attribute(&CLEANUP_STOPPED_EARLY)
    }

    fn rpcs(&self) -> RpcList<Self> {
        RpcList::new().procedure_without_input(STOP_DIGITIZATION, Self::stop_digitization)
    }
}

// dex:group group-id:start group-label:"Start"
// dex:explanation text:"Start text recognition and image clean-up at the first box, side by side."
#[derive(Default)]
struct StartDigitization;

impl Step for StartDigitization {
    type Input = DigitizationRequest;

    fn execute(&self, _context: &mut Context, input: Self::Input) -> HandlerResult<StepDecision> {
        let first_box = BoxPosition {
            collection_id: input.collection_id,
            box_count: input.box_count,
            box_number: 0,
        };
        Ok(StepDecision::go_to_many([
            StepMovement::to(&RecognizeTextBox::default(), first_box.clone()),
            StepMovement::to(&CleanUpImagesBox::default(), first_box),
        ]))
    }
}

// dex:group group-id:ocr group-label:"Text recognition"
// dex:explanation text:"Recognize the text of one box after the pause, unless the archivist asked to stop."
#[derive(Default)]
struct RecognizeTextBox {
    ocr: FakeOcrService,
}

impl Step for RecognizeTextBox {
    type Input = BoxPosition;

    fn options(&self) -> StepOptions<Self::Input> {
        box_step_options()
    }

    fn wait_for(&self, _context: &mut Context, input: Self::Input) -> HandlerResult<Wait> {
        if input.box_number == 0 {
            return Ok(Wait::skip_immediately());
        }
        Ok(Wait::until(Timer::by_duration(PAUSE_BETWEEN_BOXES)))
    }

    fn execute(&self, context: &mut Context, input: Self::Input) -> HandlerResult<StepDecision> {
        if STOP_REQUESTED.get(context)? == Some(true) || input.box_number >= input.box_count {
            OCR_STOPPED_EARLY.set(context, input.box_number < input.box_count)?;
            return Ok(StepDecision::graceful_complete(()));
        }
        let reference = format!("{}-ocr-{}", context.flow_id(), input.box_number);
        self.ocr
            .recognize_box(&reference, &input.collection_id, input.box_number, BOX_CALL_TIMEOUT);
        OCR_BOXES_DONE.set(context, input.box_number + 1)?;
        if input.box_number + 1 >= input.box_count {
            return Ok(StepDecision::graceful_complete(()));
        }
        Ok(StepDecision::go_to(
            &RecognizeTextBox::default(),
            BoxPosition {
                box_number: input.box_number + 1,
                ..input
            },
        ))
    }
}

// dex:group group-id:cleanup group-label:"Image clean-up"
// dex:explanation text:"Clean up the images of one box after the pause, unless the archivist asked to stop."
#[derive(Default)]
struct CleanUpImagesBox {
    color_correction: FakeColorCorrectionService,
}

impl Step for CleanUpImagesBox {
    type Input = BoxPosition;

    fn options(&self) -> StepOptions<Self::Input> {
        box_step_options()
    }

    fn wait_for(&self, _context: &mut Context, input: Self::Input) -> HandlerResult<Wait> {
        if input.box_number == 0 {
            return Ok(Wait::skip_immediately());
        }
        Ok(Wait::until(Timer::by_duration(PAUSE_BETWEEN_BOXES)))
    }

    fn execute(&self, context: &mut Context, input: Self::Input) -> HandlerResult<StepDecision> {
        if STOP_REQUESTED.get(context)? == Some(true) || input.box_number >= input.box_count {
            CLEANUP_STOPPED_EARLY.set(context, input.box_number < input.box_count)?;
            return Ok(StepDecision::graceful_complete(()));
        }
        let reference = format!("{}-cleanup-{}", context.flow_id(), input.box_number);
        self.color_correction
            .clean_up_box(&reference, &input.collection_id, input.box_number, BOX_CALL_TIMEOUT);
        CLEANUP_BOXES_DONE.set(context, input.box_number + 1)?;
        if input.box_number + 1 >= input.box_count {
            return Ok(StepDecision::graceful_complete(()));
        }
        Ok(StepDecision::go_to(
            &CleanUpImagesBox::default(),
            BoxPosition {
                box_number: input.box_number + 1,
                ..input
            },
        ))
    }
}
