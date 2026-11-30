//! One Flow per collection digitization. The two kinds of work are parallel
//! Steps of one lifecycle. Each kind loops one box per Step execution, and
//! the Flow state (not the process) records which boxes are done.

use std::sync::LazyLock;
use std::time::Duration;

use dex_sdk::{
    Attribute, Channel, Context, Flow, HandlerError, HandlerResult, PersistenceSchema,
    RetryPolicy, Rpc, RpcList, RpcResult, Step, StepDecision, StepList, StepMovement, StepOptions,
    Timer, Wait,
};
use serde::{Deserialize, Serialize};

use crate::services;

pub const MAX_BOXES: u32 = 2000;
/// Required pause between two boxes sent to the same service.
const PAUSE_BETWEEN_BOXES: Duration = Duration::from_secs(60);
/// A box takes 5 to 20 minutes; leave room for the service call.
const BOX_TIMEOUT: Duration = Duration::from_secs(30 * 60);

#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq)]
pub enum LaneKind {
    Ocr,
    ColorCorrection,
}

#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq)]
pub enum LaneStatus {
    Running,
    Completed,
    /// An archivist stopped this kind before all boxes were done.
    Stopped,
    /// The service kept failing after retries.
    Failed,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct LaneProgress {
    pub boxes_done: u32,
    pub box_count: u32,
    pub status: LaneStatus,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct DigitizationRequest {
    pub collection_id: String,
    pub box_count: u32,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct LaneInput {
    pub collection_id: String,
    pub next_box: u32,
    pub box_count: u32,
}

/// Which kinds to stop. `None` stops both.
#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct StopRequest {
    pub kind: Option<LaneKind>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct StopOutcome {
    pub ocr_stop_requested: bool,
    pub color_stop_requested: bool,
}

// Progress is written only by that kind's Steps, the stop flag only by the
// stop RPC, so no two writers share an Attribute.
pub static OCR_PROGRESS: LazyLock<Attribute<LaneProgress>> = LazyLock::new(|| Attribute::new("ocr-progress"));
pub static COLOR_PROGRESS: LazyLock<Attribute<LaneProgress>> = LazyLock::new(|| Attribute::new("color-progress"));
pub static OCR_STOP: LazyLock<Attribute<bool>> = LazyLock::new(|| Attribute::new("ocr-stop-requested"));
pub static COLOR_STOP: LazyLock<Attribute<bool>> = LazyLock::new(|| Attribute::new("color-stop-requested"));
// A stop only wakes the pause between boxes; the flag above is the decision.
static OCR_WAKE: LazyLock<Channel<bool>> = LazyLock::new(|| Channel::new("ocr-wake"));
static COLOR_WAKE: LazyLock<Channel<bool>> = LazyLock::new(|| Channel::new("color-wake"));

pub const STOP_DIGITIZATION: Rpc<StopRequest, StopOutcome> = Rpc::new("StopDigitization");

pub fn flow_id_for(collection_id: &str) -> String {
    format!("digitization-{collection_id}")
}

#[derive(Default)]
pub struct DigitizationFlow {
    begin: BeginDigitization,
    ocr_box: ProcessOcrBox,
    ocr_failed: RecordOcrFailure,
    color_box: ProcessColorBox,
    color_failed: RecordColorFailure,
}

impl Flow for DigitizationFlow {
    type StartInput = DigitizationRequest;

    fn steps(&self) -> StepList<'_, Self::StartInput> {
        StepList::start(&self.begin)
            .and(&self.ocr_box)
            .and(&self.ocr_failed)
            .and(&self.color_box)
            .and(&self.color_failed)
    }

    fn persistence(&self) -> PersistenceSchema {
        PersistenceSchema::new()
            .attribute(&OCR_PROGRESS)
            .attribute(&COLOR_PROGRESS)
            .attribute(&OCR_STOP)
            .attribute(&COLOR_STOP)
            .channel(&OCR_WAKE)
            .channel(&COLOR_WAKE)
    }

    fn rpcs(&self) -> RpcList<Self> {
        RpcList::new().function(STOP_DIGITIZATION, Self::stop_digitization)
    }
}

impl DigitizationFlow {
    fn stop_digitization(&self, context: &mut Context, request: StopRequest) -> HandlerResult<RpcResult<StopOutcome>> {
        let ocr = request.kind.is_none() || request.kind == Some(LaneKind::Ocr);
        let color = request.kind.is_none() || request.kind == Some(LaneKind::ColorCorrection);
        let ocr_stop_requested = ocr && request_stop(context, &OCR_PROGRESS, &OCR_STOP, &OCR_WAKE)?;
        let color_stop_requested = color && request_stop(context, &COLOR_PROGRESS, &COLOR_STOP, &COLOR_WAKE)?;
        Ok(RpcResult::new(StopOutcome { ocr_stop_requested, color_stop_requested }))
    }
}

/// Marks a still-running kind as stopping. A kind that already ended is left alone.
fn request_stop(
    context: &mut Context,
    progress: &Attribute<LaneProgress>,
    stop: &Attribute<bool>,
    wake: &Channel<bool>,
) -> HandlerResult<bool> {
    let running = progress.get(context)?.is_some_and(|p| p.status == LaneStatus::Running);
    if running {
        stop.set(context, true)?;
        wake.publish(context, true)?;
    }
    Ok(running)
}

// dex:group group-id:start group-label:"Start"
// dex:explanation text:"Record both kinds of work as running and start them in parallel."
#[derive(Default)]
struct BeginDigitization;

impl Step for BeginDigitization {
    type Input = DigitizationRequest;

    fn execute(&self, context: &mut Context, request: Self::Input) -> HandlerResult<StepDecision> {
        if request.box_count > MAX_BOXES {
            return Ok(StepDecision::force_fail(format!("a collection has at most {MAX_BOXES} boxes")));
        }
        let progress = LaneProgress { boxes_done: 0, box_count: request.box_count, status: LaneStatus::Running };
        OCR_PROGRESS.set(context, progress.clone())?;
        COLOR_PROGRESS.set(context, progress)?;
        let lane = |_: ()| LaneInput {
            collection_id: request.collection_id.clone(),
            next_box: 0,
            box_count: request.box_count,
        };
        Ok(StepDecision::go_to_many([
            StepMovement::to(&ProcessOcrBox, lane(())),
            StepMovement::to(&ProcessColorBox, lane(())),
        ]))
    }
}

fn lane_step_options(failure: impl FnOnce(StepOptions<LaneInput>) -> StepOptions<LaneInput>) -> StepOptions<LaneInput> {
    failure(
        StepOptions::new()
            .execute_method_timeout(BOX_TIMEOUT)
            .execute_retry(RetryPolicy::new().maximum_attempts(5)),
    )
}

enum LaneOutcome {
    Next(LaneInput),
    Finished(&'static str),
}

/// Handles one box of one kind. The next box starts only if no stop was
/// requested, and the progress write commits together with the decision, so
/// a restarted Worker continues from the first unfinished box.
fn run_lane_box(
    context: &mut Context,
    input: LaneInput,
    progress: &Attribute<LaneProgress>,
    stop_requested: bool,
    service: fn(&str, u32, &str) -> Result<services::BoxOutcome, String>,
    kind_name: &str,
) -> HandlerResult<LaneOutcome> {
    let finish = |context: &mut Context, done: u32, status: LaneStatus| -> HandlerResult<()> {
        progress.set(context, LaneProgress { boxes_done: done, box_count: input.box_count, status })
    };
    if stop_requested {
        finish(context, input.next_box, LaneStatus::Stopped)?;
        return Ok(LaneOutcome::Finished("stopped"));
    }
    if input.next_box >= input.box_count {
        finish(context, input.next_box, LaneStatus::Completed)?;
        return Ok(LaneOutcome::Finished("completed"));
    }
    let key = format!("{}-{kind_name}-box-{}", context.flow_id(), input.next_box);
    service(&input.collection_id, input.next_box, &key).map_err(|detail| HandlerError::new("ServiceCallFailed", detail))?;
    let done = input.next_box + 1;
    if done == input.box_count {
        finish(context, done, LaneStatus::Completed)?;
        return Ok(LaneOutcome::Finished("completed"));
    }
    finish(context, done, LaneStatus::Running)?;
    Ok(LaneOutcome::Next(LaneInput { next_box: done, ..input }))
}

// dex:group group-id:ocr group-label:"Text recognition"
// dex:explanation text:"Send the next box to the OCR service, then loop until all boxes are done or a stop is requested."
#[derive(Default)]
struct ProcessOcrBox;

impl Step for ProcessOcrBox {
    type Input = LaneInput;

    fn options(&self) -> StepOptions<Self::Input> {
        lane_step_options(|o| o.on_execute_failure_proceed_to(&RecordOcrFailure))
    }

    fn wait_for(&self, _context: &mut Context, input: Self::Input) -> HandlerResult<Wait> {
        // Pause before every box except the first. A stop wakes the pause early.
        if input.next_box == 0 {
            return Ok(Wait::skip_immediately());
        }
        Ok(Wait::any_of([OCR_WAKE.for_one(), Timer::by_duration(PAUSE_BETWEEN_BOXES)]))
    }

    fn execute(&self, context: &mut Context, input: Self::Input) -> HandlerResult<StepDecision> {
        match run_lane_box(context, input, &OCR_PROGRESS, OCR_STOP.get(context)?.unwrap_or(false), services::recognize_text, "ocr")? {
            LaneOutcome::Next(next) => Ok(StepDecision::go_to(&ProcessOcrBox, next)),
            LaneOutcome::Finished(result) => Ok(StepDecision::graceful_complete(format!("ocr {result}"))),
        }
    }
}

// dex:group group-id:ocr group-label:"Text recognition"
// dex:explanation text:"Mark text recognition as failed after the service kept failing, leaving color correction running."
#[derive(Default)]
struct RecordOcrFailure;

impl Step for RecordOcrFailure {
    type Input = LaneInput;

    fn execute(&self, context: &mut Context, input: Self::Input) -> HandlerResult<StepDecision> {
        OCR_PROGRESS.set(
            context,
            LaneProgress { boxes_done: input.next_box, box_count: input.box_count, status: LaneStatus::Failed },
        )?;
        Ok(StepDecision::graceful_complete("ocr failed".to_string()))
    }
}

// dex:group group-id:color group-label:"Color correction"
// dex:explanation text:"Send the next box to the color correction service, then loop until all boxes are done or a stop is requested."
#[derive(Default)]
struct ProcessColorBox;

impl Step for ProcessColorBox {
    type Input = LaneInput;

    fn options(&self) -> StepOptions<Self::Input> {
        lane_step_options(|o| o.on_execute_failure_proceed_to(&RecordColorFailure))
    }

    fn wait_for(&self, _context: &mut Context, input: Self::Input) -> HandlerResult<Wait> {
        // Pause before every box except the first. A stop wakes the pause early.
        if input.next_box == 0 {
            return Ok(Wait::skip_immediately());
        }
        Ok(Wait::any_of([COLOR_WAKE.for_one(), Timer::by_duration(PAUSE_BETWEEN_BOXES)]))
    }

    fn execute(&self, context: &mut Context, input: Self::Input) -> HandlerResult<StepDecision> {
        match run_lane_box(context, input, &COLOR_PROGRESS, COLOR_STOP.get(context)?.unwrap_or(false), services::correct_colors, "color")? {
            LaneOutcome::Next(next) => Ok(StepDecision::go_to(&ProcessColorBox, next)),
            LaneOutcome::Finished(result) => Ok(StepDecision::graceful_complete(format!("color correction {result}"))),
        }
    }
}

// dex:group group-id:color group-label:"Color correction"
// dex:explanation text:"Mark color correction as failed after the service kept failing, leaving text recognition running."
#[derive(Default)]
struct RecordColorFailure;

impl Step for RecordColorFailure {
    type Input = LaneInput;

    fn execute(&self, context: &mut Context, input: Self::Input) -> HandlerResult<StepDecision> {
        COLOR_PROGRESS.set(
            context,
            LaneProgress { boxes_done: input.next_box, box_count: input.box_count, status: LaneStatus::Failed },
        )?;
        Ok(StepDecision::graceful_complete("color correction failed".to_string()))
    }
}
