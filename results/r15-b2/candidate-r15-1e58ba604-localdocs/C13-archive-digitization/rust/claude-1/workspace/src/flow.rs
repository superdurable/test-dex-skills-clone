//! Digitization of one collection: two independent lanes (OCR and color
//! correction), each walking the boxes from first to last.
use std::sync::LazyLock;
use std::time::Duration;

use dex_sdk::{
    Attribute, Channel, Context, Flow, HandlerError, HandlerResult, PersistenceSchema, RetryPolicy,
    Rpc, RpcList, Step, StepDecision, StepList, StepMovement, StepOptions, Timer, Wait,
};
use serde::{Deserialize, Serialize};

/// Pause the services require between two boxes of the same customer.
const PAUSE_BETWEEN_BOXES: Duration = Duration::from_secs(60);
/// A box takes 5 to 20 minutes; leave room above the maximum.
const BOX_CALL_TIMEOUT: Duration = Duration::from_secs(30 * 60);

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct DigitizationRequest {
    pub collection_id: String,
    pub box_count: u32,
}

/// Input of one box Step of a lane: process `box_number`, of `box_count`.
#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct BoxWork {
    pub collection_id: String,
    pub box_number: u32,
    pub box_count: u32,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct LaneReport {
    pub lane: String,
    pub state: String,
    pub boxes_done: u32,
}

pub const STATE_RUNNING: &str = "running";
pub const STATE_COMPLETED: &str = "completed";
pub const STATE_STOPPED: &str = "stopped";
pub const STATE_FAILED: &str = "failed";

pub static TOTAL_BOXES: LazyLock<Attribute<u32>> = LazyLock::new(|| Attribute::new("total-boxes"));
pub static OCR_DONE: LazyLock<Attribute<u32>> = LazyLock::new(|| Attribute::new("ocr-boxes-done"));
pub static OCR_STATE: LazyLock<Attribute<String>> = LazyLock::new(|| Attribute::new("ocr-state"));
pub static OCR_STOP: LazyLock<Attribute<bool>> = LazyLock::new(|| Attribute::new("ocr-stop-requested"));
pub static COLOR_DONE: LazyLock<Attribute<u32>> = LazyLock::new(|| Attribute::new("color-boxes-done"));
pub static COLOR_STATE: LazyLock<Attribute<String>> = LazyLock::new(|| Attribute::new("color-state"));
pub static COLOR_STOP: LazyLock<Attribute<bool>> = LazyLock::new(|| Attribute::new("color-stop-requested"));
/// Wakes a lane that waits out the pause between boxes.
pub static OCR_STOP_SIGNAL: LazyLock<Channel<String>> = LazyLock::new(|| Channel::new("ocr-stop-signal"));
pub static COLOR_STOP_SIGNAL: LazyLock<Channel<String>> = LazyLock::new(|| Channel::new("color-stop-signal"));

/// Input: "ocr", "color" or "all".
pub const STOP_DIGITIZATION: Rpc<String, ()> = Rpc::new("StopDigitization");

#[derive(Default)]
pub struct DigitizationFlow {
    start: StartDigitization,
    ocr_box: ProcessOcrBox,
    color_box: ProcessColorBox,
    ocr_failed: RecordOcrFailure,
    color_failed: RecordColorFailure,
}

impl Flow for DigitizationFlow {
    type StartInput = DigitizationRequest;

    fn steps(&self) -> StepList<'_, Self::StartInput> {
        StepList::start(&self.start)
            .and(&self.ocr_box)
            .and(&self.color_box)
            .and(&self.ocr_failed)
            .and(&self.color_failed)
    }

    fn persistence(&self) -> PersistenceSchema {
        PersistenceSchema::new()
            .attribute(&TOTAL_BOXES)
            .attribute(&OCR_DONE)
            .attribute(&OCR_STATE)
            .attribute(&OCR_STOP)
            .attribute(&COLOR_DONE)
            .attribute(&COLOR_STATE)
            .attribute(&COLOR_STOP)
            .channel(&OCR_STOP_SIGNAL)
            .channel(&COLOR_STOP_SIGNAL)
    }

    fn rpcs(&self) -> RpcList<Self> {
        RpcList::new().procedure(STOP_DIGITIZATION, Self::stop_digitization)
    }
}

impl DigitizationFlow {
    /// Records the stop request and wakes the lane. Idempotent; the lane
    /// finishes the box it is working on and then ends.
    fn stop_digitization(&self, context: &mut Context, kind: String) -> HandlerResult<()> {
        let (ocr, color) = match kind.as_str() {
            "ocr" => (true, false),
            "color" => (false, true),
            "all" => (true, true),
            other => {
                return Err(HandlerError::new(
                    "InvalidKind",
                    format!("unknown kind {other}; use ocr, color or all"),
                ))
            }
        };
        if ocr && OCR_STOP.get(context)?.unwrap_or(false) == false {
            OCR_STOP.set(context, true)?;
            OCR_STOP_SIGNAL.publish(context, "stop".to_string())?;
        }
        if color && COLOR_STOP.get(context)?.unwrap_or(false) == false {
            COLOR_STOP.set(context, true)?;
            COLOR_STOP_SIGNAL.publish(context, "stop".to_string())?;
        }
        Ok(())
    }
}

// dex:group group-id:start group-label:"Start"
// dex:explanation text:"Starts the text recognition lane and the color correction lane at the first box."
#[derive(Default)]
struct StartDigitization;

impl Step for StartDigitization {
    type Input = DigitizationRequest;

    fn execute(&self, context: &mut Context, input: Self::Input) -> HandlerResult<StepDecision> {
        TOTAL_BOXES.set(context, input.box_count)?;
        OCR_DONE.set(context, 0)?;
        COLOR_DONE.set(context, 0)?;
        if input.box_count == 0 {
            OCR_STATE.set(context, STATE_COMPLETED.to_string())?;
            COLOR_STATE.set(context, STATE_COMPLETED.to_string())?;
            return Ok(StepDecision::graceful_complete("nothing to digitize".to_string()));
        }
        OCR_STATE.set(context, STATE_RUNNING.to_string())?;
        COLOR_STATE.set(context, STATE_RUNNING.to_string())?;
        let work = |n| BoxWork {
            collection_id: input.collection_id.clone(),
            box_number: n,
            box_count: input.box_count,
        };
        Ok(StepDecision::go_to_many([
            StepMovement::to(&ProcessOcrBox, work(1)),
            StepMovement::to(&ProcessColorBox, work(1)),
        ]))
    }
}

fn lane_options<I: Send + Sync + 'static>() -> StepOptions<I>
where
    I: serde::Serialize + serde::de::DeserializeOwned,
{
    StepOptions::new()
        .execute_method_timeout(BOX_CALL_TIMEOUT)
        // The service call is silent until the box is done.
        .heartbeat_timeout(BOX_CALL_TIMEOUT)
        .execute_retry(
            RetryPolicy::new()
                .maximum_attempts(8)
                .total_duration(Duration::from_secs(8 * 3600)),
        )
}

/// Calls one service for one box. The reference is derived from business
/// data only, so every retry and restart repeats the same request.
fn call_service(path: &str, kind: &str, work: &BoxWork) -> HandlerResult<()> {
    let base = std::env::var("DEX_TEST_SERVICES_URL")
        .map_err(|_| HandlerError::new("MissingConfig", "DEX_TEST_SERVICES_URL is not set"))?;
    let reference = format!("digitize-{}-{}-{}", work.collection_id, kind, work.box_number);
    let response = ureq::post(&format!("{}{}", base.trim_end_matches('/'), path))
        .timeout(Duration::from_secs(25 * 60))
        .send_json(serde_json::json!({
            "reference": reference,
            "collection_id": work.collection_id,
            "box_number": work.box_number,
        }))
        .map_err(|e| HandlerError::new("ServiceCallFailed", e.to_string()))?;
    let body: serde_json::Value = response
        .into_json()
        .map_err(|e| HandlerError::new("ServiceBadResponse", e.to_string()))?;
    if body.get("box_number").and_then(|v| v.as_u64()) != Some(work.box_number as u64) {
        return Err(HandlerError::new("ServiceBadResponse", format!("unexpected body {body}")));
    }
    Ok(())
}

/// What one box Step decides, independent of the lane.
enum LaneOutcome {
    Next(BoxWork),
    Finished(String),
}

struct Lane {
    kind: &'static str,
    path: &'static str,
    done: &'static LazyLock<Attribute<u32>>,
    state: &'static LazyLock<Attribute<String>>,
    stop: &'static LazyLock<Attribute<bool>>,
}

static OCR_LANE: Lane = Lane { kind: "ocr", path: "/ocr/boxes", done: &OCR_DONE, state: &OCR_STATE, stop: &OCR_STOP };
static COLOR_LANE: Lane = Lane {
    kind: "color",
    path: "/color-correction/boxes",
    done: &COLOR_DONE,
    state: &COLOR_STATE,
    stop: &COLOR_STOP,
};

fn run_box(context: &mut Context, lane: &Lane, work: BoxWork) -> HandlerResult<LaneOutcome> {
    if lane.stop.get(context)?.unwrap_or(false) {
        // No new box after a stop request; boxes already done stay done.
        lane.state.set(context, STATE_STOPPED.to_string())?;
        let done = lane.done.get(context)?;
        return Ok(LaneOutcome::Finished(report(lane.kind, STATE_STOPPED, done)));
    }
    call_service(lane.path, lane.kind, &work)?;
    // Committed together with the decision below: a restart never repeats a done box.
    lane.done.set(context, work.box_number)?;
    if work.box_number >= work.box_count {
        lane.state.set(context, STATE_COMPLETED.to_string())?;
        return Ok(LaneOutcome::Finished(report(lane.kind, STATE_COMPLETED, Some(work.box_number))));
    }
    Ok(LaneOutcome::Next(BoxWork { box_number: work.box_number + 1, ..work }))
}

fn fail_lane(context: &mut Context, lane: &Lane) -> HandlerResult<String> {
    lane.state.set(context, STATE_FAILED.to_string())?;
    let done = lane.done.get(context)?;
    Ok(report(lane.kind, STATE_FAILED, done))
}

// dex:group group-id:ocr group-label:"Text recognition"
// dex:explanation text:"Recognizes the text of one box, then moves to the next box unless a stop was requested."
#[derive(Default)]
struct ProcessOcrBox;

impl Step for ProcessOcrBox {
    type Input = BoxWork;

    fn options(&self) -> StepOptions<Self::Input> {
        lane_options::<BoxWork>().on_execute_failure_proceed_to(&RecordOcrFailure)
    }

    fn wait_for(&self, _context: &mut Context, input: Self::Input) -> HandlerResult<Wait> {
        if input.box_number <= 1 {
            return Ok(Wait::skip_immediately());
        }
        // The pause is a durable Timer; a stop request ends it early.
        Ok(Wait::any_of([
            Timer::by_duration(PAUSE_BETWEEN_BOXES),
            OCR_STOP_SIGNAL.for_one(),
        ]))
    }

    fn execute(&self, context: &mut Context, work: Self::Input) -> HandlerResult<StepDecision> {
        Ok(match run_box(context, &OCR_LANE, work)? {
            LaneOutcome::Next(next) => StepDecision::go_to(&ProcessOcrBox, next),
            LaneOutcome::Finished(output) => StepDecision::graceful_complete(output),
        })
    }
}

// dex:group group-id:ocr group-label:"Text recognition"
// dex:explanation text:"Marks the text recognition lane as stopped early when a box keeps failing."
#[derive(Default)]
struct RecordOcrFailure;

impl Step for RecordOcrFailure {
    type Input = BoxWork;

    fn execute(&self, context: &mut Context, _work: Self::Input) -> HandlerResult<StepDecision> {
        Ok(StepDecision::graceful_complete(fail_lane(context, &OCR_LANE)?))
    }
}

// dex:group group-id:color group-label:"Color correction"
// dex:explanation text:"Cleans up the images of one box, then moves to the next box unless a stop was requested."
#[derive(Default)]
struct ProcessColorBox;

impl Step for ProcessColorBox {
    type Input = BoxWork;

    fn options(&self) -> StepOptions<Self::Input> {
        lane_options::<BoxWork>().on_execute_failure_proceed_to(&RecordColorFailure)
    }

    fn wait_for(&self, _context: &mut Context, input: Self::Input) -> HandlerResult<Wait> {
        if input.box_number <= 1 {
            return Ok(Wait::skip_immediately());
        }
        // The pause is a durable Timer; a stop request ends it early.
        Ok(Wait::any_of([
            Timer::by_duration(PAUSE_BETWEEN_BOXES),
            COLOR_STOP_SIGNAL.for_one(),
        ]))
    }

    fn execute(&self, context: &mut Context, work: Self::Input) -> HandlerResult<StepDecision> {
        Ok(match run_box(context, &COLOR_LANE, work)? {
            LaneOutcome::Next(next) => StepDecision::go_to(&ProcessColorBox, next),
            LaneOutcome::Finished(output) => StepDecision::graceful_complete(output),
        })
    }
}

// dex:group group-id:color group-label:"Color correction"
// dex:explanation text:"Marks the color correction lane as stopped early when a box keeps failing."
#[derive(Default)]
struct RecordColorFailure;

impl Step for RecordColorFailure {
    type Input = BoxWork;

    fn execute(&self, context: &mut Context, _work: Self::Input) -> HandlerResult<StepDecision> {
        Ok(StepDecision::graceful_complete(fail_lane(context, &COLOR_LANE)?))
    }
}

fn report(lane: &str, state: &str, done: Option<u32>) -> String {
    serde_json::to_string(&LaneReport { lane: lane.into(), state: state.into(), boxes_done: done.unwrap_or(0) })
        .unwrap_or_default()
}

