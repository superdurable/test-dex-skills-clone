//! DigitizationFlow: one durable run per collection, with two independent chains
//! of Steps (OCR and color correction), one box per Step execution.

use std::sync::LazyLock;
use std::time::Duration;

use dex_sdk::*;
use serde::{Deserialize, Serialize};

/// Required pause between two boxes sent to the same service.
pub const PAUSE_BETWEEN_BOXES: Duration = Duration::from_secs(60);
/// A box takes up to 20 minutes; leave generous room.
const BOX_CALL_TIMEOUT: Duration = Duration::from_secs(45 * 60);

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct DigitizationRequest {
    pub collection_id: String,
    pub box_count: u32,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct BoxWork {
    pub collection_id: String,
    pub box_number: u32,
    pub box_count: u32,
    /// Set when a box call ended with a permanent refusal (e.g. quota exhausted).
    #[serde(default)]
    pub halt_reason: Option<String>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct StopRequest {
    pub ocr: bool,
    pub color_correction: bool,
}

#[derive(Clone, Debug, Default, Deserialize, Serialize)]
pub struct KindProgress {
    pub boxes_done: i64,
    /// "running", "completed" or "stopped"
    pub status: String,
    pub stopped_early: bool,
    pub reason: String,
}

#[derive(Clone, Debug, Default, Deserialize, Serialize)]
pub struct DigitizationStatus {
    pub collection_id: String,
    pub box_count: i64,
    pub ocr: KindProgress,
    pub color_correction: KindProgress,
}

type Attr<T> = LazyLock<Attribute<T>>;
pub static COLLECTION: Attr<String> = LazyLock::new(|| Attribute::new("collection-id"));
pub static BOX_COUNT: Attr<i64> = LazyLock::new(|| Attribute::new("box-count"));
pub static OCR_DONE: Attr<i64> = LazyLock::new(|| Attribute::new("ocr-boxes-done"));
pub static OCR_STATUS: Attr<String> = LazyLock::new(|| Attribute::new("ocr-status"));
pub static OCR_REASON: Attr<String> = LazyLock::new(|| Attribute::new("ocr-reason"));
pub static OCR_STOP: Attr<bool> = LazyLock::new(|| Attribute::new("ocr-stop-requested"));
pub static OCR_WAKE: LazyLock<Channel<bool>> = LazyLock::new(|| Channel::new("ocr-stop-wake"));
pub static CC_DONE: Attr<i64> = LazyLock::new(|| Attribute::new("color-boxes-done"));
pub static CC_STATUS: Attr<String> = LazyLock::new(|| Attribute::new("color-status"));
pub static CC_REASON: Attr<String> = LazyLock::new(|| Attribute::new("color-reason"));
pub static CC_STOP: Attr<bool> = LazyLock::new(|| Attribute::new("color-stop-requested"));
pub static CC_WAKE: LazyLock<Channel<bool>> = LazyLock::new(|| Channel::new("color-stop-wake"));

pub const STOP_DIGITIZATION: Rpc<StopRequest, ()> = Rpc::new("StopDigitization");
pub const GET_DIGITIZATION_STATUS: Rpc<(), DigitizationStatus> = Rpc::new("GetDigitizationStatus");

struct Kind {
    label: &'static str,
    path: &'static str,
    ref_tag: &'static str,
    done: &'static Attr<i64>,
    status: &'static Attr<String>,
    reason: &'static Attr<String>,
    stop: &'static Attr<bool>,
}

static OCR: Kind = Kind { label: "ocr", path: "/ocr/boxes", ref_tag: "ocr", done: &OCR_DONE, status: &OCR_STATUS, reason: &OCR_REASON, stop: &OCR_STOP };
static CC: Kind = Kind { label: "color", path: "/color-correction/boxes", ref_tag: "cc", done: &CC_DONE, status: &CC_STATUS, reason: &CC_REASON, stop: &CC_STOP };

enum Outcome {
    Next(BoxWork),
    Finished,
    Halted(String),
    /// Permanent refusal: hand over to the halt Step.
    Refused(BoxWork),
}

/// Calls the service for one box. The reference is derived from business data only,
/// so every repeat (retry, restart, overlapping attempt) is ignored by the service.
enum CallError {
    Retry(HandlerError),
    Refused(String),
}

fn call_service(kind: &Kind, work: &BoxWork) -> Result<(), CallError> {
    let base = std::env::var("DEX_TEST_SERVICES_URL")
        .map_err(|e| CallError::Retry(HandlerError::new("MissingServicesUrl", e.to_string())))?;
    let agent = ureq::AgentBuilder::new().timeout(BOX_CALL_TIMEOUT).build();
    let reference = format!("{}-{}-{}", work.collection_id, kind.ref_tag, work.box_number);
    let result = agent
        .post(&format!("{}{}", base.trim_end_matches('/'), kind.path))
        .send_json(serde_json::json!({
            "reference": reference,
            "collection_id": work.collection_id,
            "box_number": work.box_number,
        }));
    match result {
        Ok(_) => Ok(()),
        Err(ureq::Error::Status(code, resp)) => {
            let body = resp.into_string().unwrap_or_default();
            // Pause violations / rate limits / timeouts are transient: retry with backoff.
            if matches!(code, 408 | 409 | 423 | 425 | 429) || code >= 500 {
                Err(CallError::Retry(HandlerError::new("ServiceBusy", format!("{code}: {body}"))))
            } else {
                Err(CallError::Refused(format!("{code}: {body}")))
            }
        }
        Err(e) => Err(CallError::Retry(HandlerError::new("ServiceUnreachable", e.to_string()))),
    }
}

fn run_box(kind: &Kind, context: &mut Context, work: BoxWork) -> HandlerResult<Outcome> {
    if kind.stop.get(context)?.unwrap_or(false) {
        kind.status.set(context, "stopped".to_string())?;
        kind.reason.set(context, "stopped by archivist".to_string())?;
        return Ok(Outcome::Halted("stopped by archivist".into()));
    }
    if let Some(reason) = &work.halt_reason {
        kind.status.set(context, "stopped".to_string())?;
        kind.reason.set(context, reason.clone())?;
        return Ok(Outcome::Halted(reason.clone()));
    }
    match call_service(kind, &work) {
        Ok(()) => {}
        Err(CallError::Refused(detail)) => {
            let mut w = work;
            w.halt_reason = Some(format!("{} service refused box {}: {detail}", kind.label, w.box_number));
            return Ok(Outcome::Refused(w));
        }
        Err(CallError::Retry(e)) => return Err(e),
    }
    kind.done.set(context, work.box_number as i64)?;
    if work.box_number >= work.box_count {
        kind.status.set(context, "completed".to_string())?;
        return Ok(Outcome::Finished);
    }
    Ok(Outcome::Next(BoxWork { box_number: work.box_number + 1, ..work }))
}

fn record_halt(kind: &Kind, context: &mut Context, work: BoxWork) -> HandlerResult<String> {
    let reason = match (&work.halt_reason, context.recovery_error()) {
        (Some(r), _) => r.clone(),
        (None, Some(e)) => format!("{}: {}", e.error_type(), e.detail()),
        (None, None) => "stopped".to_string(),
    };
    kind.status.set(context, "stopped".to_string())?;
    kind.reason.set(context, reason.clone())?;
    Ok(reason)
}

fn box_options(halt_step: &impl Step<Input = BoxWork>) -> StepOptions<BoxWork> {
    StepOptions::new()
        .execute_method_timeout(BOX_CALL_TIMEOUT + Duration::from_secs(60))
        .heartbeat_timeout(BOX_CALL_TIMEOUT + Duration::from_secs(120))
        .execute_retry(
            RetryPolicy::new()
                .initial_interval(Duration::from_secs(15))
                .maximum_interval(Duration::from_secs(120))
                .total_duration(Duration::from_secs(12 * 3600)),
        )
        .on_execute_failure_proceed_to(halt_step)
}

#[derive(Default)]
pub struct DigitizationFlow {
    begin: BeginDigitization,
    ocr_box: RecognizeBox,
    ocr_halt: HaltRecognition,
    cc_box: CorrectBox,
    cc_halt: HaltCorrection,
}

impl Flow for DigitizationFlow {
    type StartInput = DigitizationRequest;

    fn steps(&self) -> StepList<'_, Self::StartInput> {
        StepList::start(&self.begin)
            .and(&self.ocr_box)
            .and(&self.ocr_halt)
            .and(&self.cc_box)
            .and(&self.cc_halt)
    }

    fn persistence(&self) -> PersistenceSchema {
        PersistenceSchema::new()
            .attribute(&COLLECTION)
            .attribute(&BOX_COUNT)
            .attribute(&OCR_DONE)
            .attribute(&OCR_STATUS)
            .attribute(&OCR_REASON)
            .attribute(&OCR_STOP)
            .attribute(&CC_DONE)
            .attribute(&CC_STATUS)
            .attribute(&CC_REASON)
            .attribute(&CC_STOP)
            .channel(&OCR_WAKE)
            .channel(&CC_WAKE)
    }

    fn rpcs(&self) -> RpcList<Self> {
        RpcList::new()
            .procedure(STOP_DIGITIZATION, Self::stop_digitization)
            .function_without_input(GET_DIGITIZATION_STATUS, Self::get_status)
    }
}

impl DigitizationFlow {
    /// Records the stop request durably, then wakes the chain if it is in its pause.
    /// A chain that is mid-box finishes it and sees the request before the next box.
    fn stop_digitization(&self, context: &mut Context, request: StopRequest) -> HandlerResult<()> {
        if request.ocr {
            OCR_STOP.set(context, true)?;
            OCR_WAKE.publish(context, true)?;
        }
        if request.color_correction {
            CC_STOP.set(context, true)?;
            CC_WAKE.publish(context, true)?;
        }
        Ok(())
    }

    fn get_status(&self, context: &mut Context) -> HandlerResult<RpcResult<DigitizationStatus>> {
        let progress = |done: &Attr<i64>, status: &Attr<String>, reason: &Attr<String>| -> HandlerResult<KindProgress> {
            let status = status.get(context)?.unwrap_or_else(|| "running".into());
            Ok(KindProgress {
                boxes_done: done.get(context)?.unwrap_or(0),
                stopped_early: status == "stopped",
                status,
                reason: reason.get(context)?.unwrap_or_default(),
            })
        };
        Ok(RpcResult::new(DigitizationStatus {
            collection_id: COLLECTION.get(context)?.unwrap_or_default(),
            box_count: BOX_COUNT.get(context)?.unwrap_or(0),
            ocr: progress(&OCR_DONE, &OCR_STATUS, &OCR_REASON)?,
            color_correction: progress(&CC_DONE, &CC_STATUS, &CC_REASON)?,
        }))
    }
}

// dex:group group-id:start group-label:"Start"
// dex:explanation text:"Records the collection and starts the OCR and color correction chains together."
#[derive(Default)]
struct BeginDigitization;

impl Step for BeginDigitization {
    type Input = DigitizationRequest;

    fn execute(&self, context: &mut Context, request: Self::Input) -> HandlerResult<StepDecision> {
        COLLECTION.set(context, request.collection_id.clone())?;
        BOX_COUNT.set(context, request.box_count as i64)?;
        OCR_DONE.set(context, 0)?;
        CC_DONE.set(context, 0)?;
        if request.box_count == 0 {
            OCR_STATUS.set(context, "completed".to_string())?;
            CC_STATUS.set(context, "completed".to_string())?;
            return Ok(StepDecision::graceful_complete("nothing to digitize".to_string()));
        }
        OCR_STATUS.set(context, "running".to_string())?;
        CC_STATUS.set(context, "running".to_string())?;
        let work = BoxWork {
            collection_id: request.collection_id,
            box_number: 1,
            box_count: request.box_count,
            halt_reason: None,
        };
        Ok(StepDecision::go_to_many([
            StepMovement::to(&RecognizeBox, work.clone()),
            StepMovement::to(&CorrectBox, work),
        ]))
    }
}

// dex:group group-id:ocr group-label:"Text recognition"
// dex:explanation text:"Waits the one-minute pause, then recognizes the text of one box and moves to the next."
#[derive(Default)]
struct RecognizeBox;

impl Step for RecognizeBox {
    type Input = BoxWork;

    fn options(&self) -> StepOptions<Self::Input> {
        box_options(&HaltRecognition)
    }

    fn wait_for(&self, _context: &mut Context, work: Self::Input) -> HandlerResult<Wait> {
        if work.box_number <= 1 {
            return Ok(Wait::skip_immediately());
        }
        // The 1-minute pause between boxes is a durable Timer; a stop request cuts it short.
        Ok(Wait::any_of([OCR_WAKE.for_one(), Timer::by_duration(PAUSE_BETWEEN_BOXES)]))
    }

    fn execute(&self, context: &mut Context, work: Self::Input) -> HandlerResult<StepDecision> {
        Ok(match run_box(&OCR, context, work)? {
            Outcome::Next(w) => StepDecision::go_to(&RecognizeBox, w),
            Outcome::Finished => StepDecision::graceful_complete("ocr completed".to_string()),
            Outcome::Halted(r) => StepDecision::graceful_complete(format!("ocr stopped early: {r}")),
            Outcome::Refused(w) => StepDecision::go_to(&HaltRecognition, w),
        })
    }
}

// dex:group group-id:ocr group-label:"Text recognition"
// dex:explanation text:"Marks text recognition as stopped early after a refusal or exhausted retries."
#[derive(Default)]
struct HaltRecognition;

impl Step for HaltRecognition {
    type Input = BoxWork;

    fn execute(&self, context: &mut Context, work: Self::Input) -> HandlerResult<StepDecision> {
        let reason = record_halt(&OCR, context, work)?;
        Ok(StepDecision::graceful_complete(format!("ocr stopped early: {reason}")))
    }
}

// dex:group group-id:color group-label:"Color correction"
// dex:explanation text:"Waits the one-minute pause, then cleans up the images of one box and moves to the next."
#[derive(Default)]
struct CorrectBox;

impl Step for CorrectBox {
    type Input = BoxWork;

    fn options(&self) -> StepOptions<Self::Input> {
        box_options(&HaltCorrection)
    }

    fn wait_for(&self, _context: &mut Context, work: Self::Input) -> HandlerResult<Wait> {
        if work.box_number <= 1 {
            return Ok(Wait::skip_immediately());
        }
        // The 1-minute pause between boxes is a durable Timer; a stop request cuts it short.
        Ok(Wait::any_of([CC_WAKE.for_one(), Timer::by_duration(PAUSE_BETWEEN_BOXES)]))
    }

    fn execute(&self, context: &mut Context, work: Self::Input) -> HandlerResult<StepDecision> {
        Ok(match run_box(&CC, context, work)? {
            Outcome::Next(w) => StepDecision::go_to(&CorrectBox, w),
            Outcome::Finished => StepDecision::graceful_complete("color correction completed".to_string()),
            Outcome::Halted(r) => StepDecision::graceful_complete(format!("color correction stopped early: {r}")),
            Outcome::Refused(w) => StepDecision::go_to(&HaltCorrection, w),
        })
    }
}

// dex:group group-id:color group-label:"Color correction"
// dex:explanation text:"Marks color correction as stopped early after a refusal or exhausted retries."
#[derive(Default)]
struct HaltCorrection;

impl Step for HaltCorrection {
    type Input = BoxWork;

    fn execute(&self, context: &mut Context, work: Self::Input) -> HandlerResult<StepDecision> {
        let reason = record_halt(&CC, context, work)?;
        Ok(StepDecision::graceful_complete(format!("color correction stopped early: {reason}")))
    }
}

pub fn create_registry() -> SdkResult<Registry> {
    Registry::new().register(DigitizationFlow::default())
}
