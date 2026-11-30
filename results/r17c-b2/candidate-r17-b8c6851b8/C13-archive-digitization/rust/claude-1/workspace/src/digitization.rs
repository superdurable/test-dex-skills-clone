use std::sync::LazyLock;
use std::time::Duration;

use dex_sdk::*;
use serde::{Deserialize, Serialize};

/// Documented pause the services require between two boxes of the same customer.
const PAUSE_BETWEEN_BOXES: Duration = Duration::from_secs(60);
/// A box takes 5-20 minutes; one call may block that long.
const HTTP_TIMEOUT: Duration = Duration::from_secs(30 * 60);
/// Consecutive failed calls for one box before that kind gives up ("failed").
const MAX_FAILED_CALLS: u32 = 60;

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct DigitizationRequest {
    pub collection_id: String,
    /// Boxes are numbered 1..=box_count.
    pub box_count: u32,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct BoxWork {
    pub collection_id: String,
    pub box_count: u32,
    pub box_number: u32,
    /// Failed service calls so far for this box (never a finished box).
    #[serde(default)]
    pub failed_calls: u32,
}

/// Per-kind progress as archivists see it.
#[derive(Clone, Debug, Default, Deserialize, Serialize)]
pub struct KindProgress {
    pub boxes_done: u32,
    /// "pending" | "running" | "completed" | "stopped" | "failed"
    pub status: String,
    pub stopped_early: bool,
}

#[derive(Clone, Debug, Default, Deserialize, Serialize)]
pub struct DigitizationStatus {
    pub box_count: u32,
    pub stop_requested: bool,
    pub ocr: KindProgress,
    pub color_correction: KindProgress,
}

pub static BOX_COUNT: LazyLock<Attribute<u32>> = LazyLock::new(|| Attribute::new("box-count"));
pub static STOP_REQUESTED: LazyLock<Attribute<bool>> = LazyLock::new(|| Attribute::new("stop-requested"));
pub static OCR_DONE: LazyLock<Attribute<u32>> = LazyLock::new(|| Attribute::new("ocr-boxes-done"));
pub static OCR_STATUS: LazyLock<Attribute<String>> = LazyLock::new(|| Attribute::new("ocr-status"));
pub static CC_DONE: LazyLock<Attribute<u32>> = LazyLock::new(|| Attribute::new("color-correction-boxes-done"));
pub static CC_STATUS: LazyLock<Attribute<String>> = LazyLock::new(|| Attribute::new("color-correction-status"));
pub static OCR_STOP: LazyLock<Channel<bool>> = LazyLock::new(|| Channel::new("ocr-stop"));
pub static CC_STOP: LazyLock<Channel<bool>> = LazyLock::new(|| Channel::new("color-correction-stop"));

pub const STOP_DIGITIZATION: Rpc<(), ()> = Rpc::new("StopDigitization");

pub fn flow_id_for(collection_id: &str) -> String {
    format!("digitization-{collection_id}")
}

#[derive(Default)]
pub struct DigitizationFlow {
    begin: BeginDigitization,
    ocr: RecognizeBoxText,
    cc: CorrectBoxColors,
}

impl Flow for DigitizationFlow {
    type StartInput = DigitizationRequest;

    fn steps(&self) -> StepList<'_, Self::StartInput> {
        StepList::start(&self.begin).and(&self.ocr).and(&self.cc)
    }

    fn persistence(&self) -> PersistenceSchema {
        PersistenceSchema::new()
            .attribute(&BOX_COUNT)
            .attribute(&STOP_REQUESTED)
            .attribute(&OCR_DONE)
            .attribute(&OCR_STATUS)
            .attribute(&CC_DONE)
            .attribute(&CC_STATUS)
            .channel(&OCR_STOP)
            .channel(&CC_STOP)
    }

    fn rpcs(&self) -> RpcList<Self> {
        RpcList::new().procedure_without_input(STOP_DIGITIZATION, Self::stop_digitization)
    }
}

impl DigitizationFlow {
    /// Idempotent: records the stop and wakes both kinds' pauses. It never cancels a running box.
    fn stop_digitization(&self, context: &mut Context) -> HandlerResult<()> {
        STOP_REQUESTED.set(context, true)?;
        OCR_STOP.publish(context, true)?;
        CC_STOP.publish(context, true)
    }
}

// dex:group group-id:start group-label:"Start"
// dex:explanation text:"Starts text recognition and color correction side by side."
#[derive(Default)]
struct BeginDigitization;

impl Step for BeginDigitization {
    type Input = DigitizationRequest;

    fn execute(&self, context: &mut Context, request: Self::Input) -> HandlerResult<StepDecision> {
        BOX_COUNT.set(context, request.box_count)?;
        STOP_REQUESTED.set(context, false)?;
        OCR_DONE.set(context, 0)?;
        CC_DONE.set(context, 0)?;
        OCR_STATUS.set(context, "running".to_string())?;
        CC_STATUS.set(context, "running".to_string())?;
        let work = BoxWork {
            collection_id: request.collection_id,
            box_count: request.box_count,
            box_number: 1,
            failed_calls: 0,
        };
        Ok(StepDecision::go_to_many([
            StepMovement::to(&RecognizeBoxText, work.clone()),
            StepMovement::to(&CorrectBoxColors, work),
        ]))
    }
}

#[derive(Clone, Copy, PartialEq)]
enum Kind {
    Ocr,
    ColorCorrection,
}

impl Kind {
    fn path(self) -> &'static str {
        match self {
            Kind::Ocr => "/ocr/boxes",
            Kind::ColorCorrection => "/color-correction/boxes",
        }
    }
    fn tag(self) -> &'static str {
        match self {
            Kind::Ocr => "ocr",
            Kind::ColorCorrection => "color-correction",
        }
    }
    fn done(self) -> &'static LazyLock<Attribute<u32>> {
        match self {
            Kind::Ocr => &OCR_DONE,
            Kind::ColorCorrection => &CC_DONE,
        }
    }
    fn status(self) -> &'static LazyLock<Attribute<String>> {
        match self {
            Kind::Ocr => &OCR_STATUS,
            Kind::ColorCorrection => &CC_STATUS,
        }
    }
}

fn box_options<S: Step<Input = BoxWork>>() -> StepOptions<BoxWork> {
    // One call blocks up to ~20 minutes with no heartbeat, so heartbeat/method timeouts cover it.
    StepOptions::new()
        .execute_method_timeout(Duration::from_secs(40 * 60))
        .heartbeat_timeout(Duration::from_secs(40 * 60))
        .execute_retry(
            RetryPolicy::new()
                .initial_interval(Duration::from_secs(60))
                .backoff_coefficient(1.0)
                .maximum_interval(Duration::from_secs(60))
                .total_duration(Duration::from_secs(12 * 3600)),
        )
}

/// Whether a pause (raced with a stop request) precedes this attempt: before every box except the
/// first, and before a repeated call after a failure.
fn needs_pause(work: &BoxWork) -> bool {
    work.box_number > 1 || work.failed_calls > 0
}

enum Outcome {
    Finish(String),
    Next(BoxWork),
}

fn evaluate_box(kind: Kind, context: &mut Context, work: BoxWork) -> HandlerResult<Outcome> {
    let stop_woke_us = needs_pause(&work) && !context.has_any_timer_fired();
    let stop_requested = STOP_REQUESTED.get(context)?.unwrap_or(false) || stop_woke_us;
    if work.box_number > work.box_count {
        kind.status().set(context, "completed".to_string())?;
        return Ok(Outcome::Finish(format!("{} completed", kind.tag())));
    }
    if stop_requested {
        // The box has not been started: stop here.
        kind.done().set(context, work.box_number - 1)?;
        kind.status().set(context, "stopped".to_string())?;
        return Ok(Outcome::Finish(format!("{} stopped", kind.tag())));
    }
    match call_service(kind, context.flow_id(), &work) {
        Ok(()) => {
            kind.done().set(context, work.box_number)?;
            let next = BoxWork { box_number: work.box_number + 1, failed_calls: 0, ..work };
            if next.box_number > next.box_count {
                kind.status().set(context, "completed".to_string())?;
                return Ok(Outcome::Finish(format!("{} completed", kind.tag())));
            }
            Ok(Outcome::Next(next))
        }
        Err(error) => {
            tracing::warn!(kind = kind.tag(), box_number = work.box_number, %error, "service call failed");
            if work.failed_calls + 1 >= MAX_FAILED_CALLS {
                kind.status().set(context, "failed".to_string())?;
                return Ok(Outcome::Finish(format!("{} failed: {error}", kind.tag())));
            }
            Ok(Outcome::Next(BoxWork { failed_calls: work.failed_calls + 1, ..work }))
        }
    }
}

/// The reference is derived from business data only, so any repeat of this box, after a crash,
/// retry or restart, is ignored by the service and returns the original result.
fn call_service(kind: Kind, flow_id: &str, work: &BoxWork) -> Result<(), String> {
    let base = std::env::var("DEX_TEST_SERVICES_URL").map_err(|_| "DEX_TEST_SERVICES_URL not set".to_string())?;
    let url = format!("{}{}", base.trim_end_matches('/'), kind.path());
    let body = serde_json::json!({
        "reference": format!("{flow_id}-{}-box-{}", kind.tag(), work.box_number),
        "collection_id": work.collection_id,
        "box_number": work.box_number,
    });
    let agent = ureq::AgentBuilder::new().timeout(HTTP_TIMEOUT).build();
    match agent.post(&url).send_json(body) {
        Ok(_) => Ok(()),
        Err(ureq::Error::Status(code, response)) => {
            Err(format!("HTTP {code}: {}", response.into_string().unwrap_or_default()))
        }
        Err(other) => Err(other.to_string()),
    }
}

// dex:group group-id:ocr group-label:"Text recognition"
// dex:explanation text:"Recognizes the text of one box, then moves to the next box."
#[derive(Default)]
struct RecognizeBoxText;

impl Step for RecognizeBoxText {
    type Input = BoxWork;
    fn options(&self) -> StepOptions<Self::Input> {
        box_options::<Self>().execute_load_channel(&OCR_STOP)
    }
    fn wait_for(&self, _context: &mut Context, work: Self::Input) -> HandlerResult<Wait> {
        if !needs_pause(&work) {
            return Ok(Wait::skip_immediately());
        }
        Ok(Wait::any_of([Timer::by_duration(PAUSE_BETWEEN_BOXES), OCR_STOP.for_one()]))
    }
    fn execute(&self, context: &mut Context, work: Self::Input) -> HandlerResult<StepDecision> {
        Ok(match evaluate_box(Kind::Ocr, context, work)? {
            Outcome::Finish(summary) => StepDecision::graceful_complete(summary),
            Outcome::Next(next) => StepDecision::go_to(&RecognizeBoxText, next),
        })
    }
}

// dex:group group-id:color group-label:"Color correction"
// dex:explanation text:"Cleans up the images of one box, then moves to the next box."
#[derive(Default)]
struct CorrectBoxColors;

impl Step for CorrectBoxColors {
    type Input = BoxWork;
    fn options(&self) -> StepOptions<Self::Input> {
        box_options::<Self>().execute_load_channel(&CC_STOP)
    }
    fn wait_for(&self, _context: &mut Context, work: Self::Input) -> HandlerResult<Wait> {
        if !needs_pause(&work) {
            return Ok(Wait::skip_immediately());
        }
        Ok(Wait::any_of([Timer::by_duration(PAUSE_BETWEEN_BOXES), CC_STOP.for_one()]))
    }
    fn execute(&self, context: &mut Context, work: Self::Input) -> HandlerResult<StepDecision> {
        Ok(match evaluate_box(Kind::ColorCorrection, context, work)? {
            Outcome::Finish(summary) => StepDecision::graceful_complete(summary),
            Outcome::Next(next) => StepDecision::go_to(&CorrectBoxColors, next),
        })
    }
}
