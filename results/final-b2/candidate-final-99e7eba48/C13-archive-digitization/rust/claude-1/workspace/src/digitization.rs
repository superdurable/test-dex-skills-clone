//! One Flow per collection digitization. Text recognition and color correction
//! are two parallel Step chains of the same lifecycle; neither waits for the other.

use std::sync::LazyLock;
use std::time::Duration;

use dex_sdk::*;
use serde::{Deserialize, Serialize};

use crate::services;

/// Required service pause between two boxes of the same customer.
const PAUSE_BETWEEN_BOXES: Duration = Duration::from_secs(60);

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct DigitizationRequest {
    pub collection_id: String,
    pub customer_id: String,
    pub total_boxes: u32,
}

/// Input of one box Step; `box_index` is the box about to be processed.
#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct BoxJob {
    pub collection_id: String,
    pub customer_id: String,
    pub total_boxes: u32,
    pub box_index: u32,
}

#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq)]
pub enum KindState {
    Running,
    Completed,
    StoppedEarly,
    Failed,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct KindProgress {
    pub boxes_done: u32,
    pub total_boxes: u32,
    pub state: KindState,
    /// True when the kind ended without processing every box (stopped or failed).
    pub stopped_early: bool,
    pub detail: String,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct DigitizationProgress {
    pub text_recognition: Option<KindProgress>,
    pub color_correction: Option<KindProgress>,
    pub stop_requested: bool,
}

pub static TEXT_RECOGNITION_PROGRESS: LazyLock<Attribute<KindProgress>> =
    LazyLock::new(|| Attribute::new("text-recognition-progress"));
pub static COLOR_CORRECTION_PROGRESS: LazyLock<Attribute<KindProgress>> =
    LazyLock::new(|| Attribute::new("color-correction-progress"));
pub static STOP_REQUESTED: LazyLock<Attribute<bool>> =
    LazyLock::new(|| Attribute::new("stop-requested"));

pub const STOP_DIGITIZATION: Rpc<(), ()> = Rpc::new("StopDigitization");
pub const GET_DIGITIZATION_PROGRESS: Rpc<(), DigitizationProgress> =
    Rpc::new("GetDigitizationProgress");

#[derive(Default)]
pub struct DigitizationFlow {
    open_digitization: OpenDigitization,
    recognize_box_text: RecognizeBoxText,
    correct_box_colors: CorrectBoxColors,
    record_text_recognition_failure: RecordTextRecognitionFailure,
    record_color_correction_failure: RecordColorCorrectionFailure,
}

impl Flow for DigitizationFlow {
    type StartInput = DigitizationRequest;

    fn steps(&self) -> StepList<'_, Self::StartInput> {
        StepList::start(&self.open_digitization)
            .and(&self.recognize_box_text)
            .and(&self.correct_box_colors)
            .and(&self.record_text_recognition_failure)
            .and(&self.record_color_correction_failure)
    }

    fn persistence(&self) -> PersistenceSchema {
        PersistenceSchema::new()
            .attribute(&TEXT_RECOGNITION_PROGRESS)
            .attribute(&COLOR_CORRECTION_PROGRESS)
            .attribute(&STOP_REQUESTED)
    }

    fn rpcs(&self) -> RpcList<Self> {
        RpcList::new()
            .procedure_without_input(STOP_DIGITIZATION, Self::stop_digitization)
            .function_without_input(GET_DIGITIZATION_PROGRESS, Self::get_digitization_progress)
    }
}

impl DigitizationFlow {
    fn stop_digitization(&self, context: &mut Context) -> HandlerResult<()> {
        STOP_REQUESTED.set(context, true)
    }

    fn get_digitization_progress(
        &self,
        context: &mut Context,
    ) -> HandlerResult<RpcResult<DigitizationProgress>> {
        Ok(RpcResult::new(read_progress(context)?))
    }
}

fn read_progress(context: &mut Context) -> HandlerResult<DigitizationProgress> {
    Ok(DigitizationProgress {
        text_recognition: TEXT_RECOGNITION_PROGRESS.get(context)?,
        color_correction: COLOR_CORRECTION_PROGRESS.get(context)?,
        stop_requested: STOP_REQUESTED.get(context)?.unwrap_or(false),
    })
}

fn progress(job: &BoxJob, boxes_done: u32, state: KindState, detail: &str) -> KindProgress {
    KindProgress {
        boxes_done,
        total_boxes: job.total_boxes,
        state,
        stopped_early: matches!(state, KindState::StoppedEarly | KindState::Failed),
        detail: detail.to_string(),
    }
}

fn box_job(request: &DigitizationRequest, box_index: u32) -> BoxJob {
    BoxJob {
        collection_id: request.collection_id.clone(),
        customer_id: request.customer_id.clone(),
        total_boxes: request.total_boxes,
        box_index,
    }
}

/// The 1 minute pause comes before every box except the first.
fn pause_before_box(job: &BoxJob) -> Wait {
    if job.box_index == 0 || job.box_index >= job.total_boxes {
        Wait::skip_immediately()
    } else {
        Wait::until(Timer::by_duration(PAUSE_BETWEEN_BOXES))
    }
}

/// A box takes up to 20 minutes, so attempts get a 30 minute budget and a
/// heartbeat timeout as long as the method timeout (the call is silent).
const BOX_ATTEMPT_TIMEOUT: Duration = Duration::from_secs(30 * 60);

fn box_retry() -> RetryPolicy {
    RetryPolicy::new()
        .maximum_attempts(3)
        .initial_interval(Duration::from_secs(30))
        .total_duration(Duration::from_secs(3 * 30 * 60 + 5 * 60))
}

#[derive(Default)]
struct OpenDigitization;

impl Step for OpenDigitization {
    type Input = DigitizationRequest;

    fn execute(&self, context: &mut Context, request: Self::Input) -> HandlerResult<StepDecision> {
        let first = box_job(&request, 0);
        STOP_REQUESTED.set(context, false)?;
        TEXT_RECOGNITION_PROGRESS.set(context, progress(&first, 0, KindState::Running, "started"))?;
        COLOR_CORRECTION_PROGRESS.set(context, progress(&first, 0, KindState::Running, "started"))?;
        Ok(StepDecision::go_to_many([
            StepMovement::to(&RecognizeBoxText, first.clone()),
            StepMovement::to(&CorrectBoxColors, first),
        ]))
    }
}

#[derive(Default)]
struct RecognizeBoxText;

impl Step for RecognizeBoxText {
    type Input = BoxJob;

    fn options(&self) -> StepOptions<Self::Input> {
        StepOptions::new()
            .execute_method_timeout(BOX_ATTEMPT_TIMEOUT)
            .heartbeat_timeout(BOX_ATTEMPT_TIMEOUT)
            .execute_retry(box_retry())
            .on_execute_failure_proceed_to(&RecordTextRecognitionFailure)
    }

    fn wait_for(&self, _context: &mut Context, job: Self::Input) -> HandlerResult<Wait> {
        Ok(pause_before_box(&job))
    }

    fn execute(&self, context: &mut Context, job: Self::Input) -> HandlerResult<StepDecision> {
        if job.box_index >= job.total_boxes {
            TEXT_RECOGNITION_PROGRESS.set(
                context,
                progress(&job, job.box_index, KindState::Completed, "all boxes recognized"),
            )?;
            return Ok(StepDecision::graceful_complete("text recognition completed".to_string()));
        }
        if STOP_REQUESTED.get(context)?.unwrap_or(false) {
            TEXT_RECOGNITION_PROGRESS.set(
                context,
                progress(&job, job.box_index, KindState::StoppedEarly, "stopped by archivist"),
            )?;
            return Ok(StepDecision::graceful_complete("text recognition stopped".to_string()));
        }
        services::recognize_text(&job.collection_id, job.box_index).map_err(|message| HandlerError::new("ServiceFailure", message))?;
        // The count and the next box commit together with this decision, so a
        // finished box is never processed again after a restart.
        let done = job.box_index + 1;
        if done == job.total_boxes {
            TEXT_RECOGNITION_PROGRESS.set(
                context,
                progress(&job, done, KindState::Completed, "all boxes recognized"),
            )?;
            return Ok(StepDecision::graceful_complete("text recognition completed".to_string()));
        }
        TEXT_RECOGNITION_PROGRESS.set(context, progress(&job, done, KindState::Running, "processing"))?;
        Ok(StepDecision::go_to(&RecognizeBoxText, BoxJob { box_index: done, ..job }))
    }
}

#[derive(Default)]
struct CorrectBoxColors;

impl Step for CorrectBoxColors {
    type Input = BoxJob;

    fn options(&self) -> StepOptions<Self::Input> {
        StepOptions::new()
            .execute_method_timeout(BOX_ATTEMPT_TIMEOUT)
            .heartbeat_timeout(BOX_ATTEMPT_TIMEOUT)
            .execute_retry(box_retry())
            .on_execute_failure_proceed_to(&RecordColorCorrectionFailure)
    }

    fn wait_for(&self, _context: &mut Context, job: Self::Input) -> HandlerResult<Wait> {
        Ok(pause_before_box(&job))
    }

    fn execute(&self, context: &mut Context, job: Self::Input) -> HandlerResult<StepDecision> {
        if job.box_index >= job.total_boxes {
            COLOR_CORRECTION_PROGRESS.set(
                context,
                progress(&job, job.box_index, KindState::Completed, "all boxes corrected"),
            )?;
            return Ok(StepDecision::graceful_complete("color correction completed".to_string()));
        }
        if STOP_REQUESTED.get(context)?.unwrap_or(false) {
            COLOR_CORRECTION_PROGRESS.set(
                context,
                progress(&job, job.box_index, KindState::StoppedEarly, "stopped by archivist"),
            )?;
            return Ok(StepDecision::graceful_complete("color correction stopped".to_string()));
        }
        services::correct_colors(&job.collection_id, job.box_index).map_err(|message| HandlerError::new("ServiceFailure", message))?;
        let done = job.box_index + 1;
        if done == job.total_boxes {
            COLOR_CORRECTION_PROGRESS.set(
                context,
                progress(&job, done, KindState::Completed, "all boxes corrected"),
            )?;
            return Ok(StepDecision::graceful_complete("color correction completed".to_string()));
        }
        COLOR_CORRECTION_PROGRESS.set(context, progress(&job, done, KindState::Running, "processing"))?;
        Ok(StepDecision::go_to(&CorrectBoxColors, BoxJob { box_index: done, ..job }))
    }
}

/// Reached when a box keeps failing: this kind ends early; the other continues.
#[derive(Default)]
struct RecordTextRecognitionFailure;

impl Step for RecordTextRecognitionFailure {
    type Input = BoxJob;

    fn execute(&self, context: &mut Context, job: Self::Input) -> HandlerResult<StepDecision> {
        let detail = format!("box {} failed after retries", job.box_index);
        TEXT_RECOGNITION_PROGRESS
            .set(context, progress(&job, job.box_index, KindState::Failed, &detail))?;
        Ok(StepDecision::graceful_complete("text recognition failed".to_string()))
    }
}

#[derive(Default)]
struct RecordColorCorrectionFailure;

impl Step for RecordColorCorrectionFailure {
    type Input = BoxJob;

    fn execute(&self, context: &mut Context, job: Self::Input) -> HandlerResult<StepDecision> {
        let detail = format!("box {} failed after retries", job.box_index);
        COLOR_CORRECTION_PROGRESS
            .set(context, progress(&job, job.box_index, KindState::Failed, &detail))?;
        Ok(StepDecision::graceful_complete("color correction failed".to_string()))
    }
}

pub fn create_registry() -> SdkResult<Registry> {
    Registry::new().register(DigitizationFlow::default())
}
