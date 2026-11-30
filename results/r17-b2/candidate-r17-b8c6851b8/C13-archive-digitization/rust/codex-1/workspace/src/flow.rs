use std::sync::LazyLock;
use std::time::Duration;

use dex_sdk::{
    Attribute, Channel, ChannelMap, Context, Flow, HandlerError, HandlerResult, PersistenceSchema,
    RetryPolicy, Rpc, RpcList, Step, StepDecision, StepDurability, StepList, StepMovement,
    StepOptions, Timer, Wait,
};
use serde::{Deserialize, Serialize};

use crate::services::Services;

const BOX_PAUSE: Duration = Duration::from_secs(60);

pub static COLLECTION: LazyLock<Attribute<Collection>> =
    LazyLock::new(|| Attribute::new("collection"));
pub static OCR: LazyLock<Attribute<Progress>> = LazyLock::new(|| Attribute::new("ocr"));
pub static COLOR: LazyLock<Attribute<Progress>> =
    LazyLock::new(|| Attribute::new("color-correction"));
pub static STOP_REQUESTED: LazyLock<Attribute<bool>> =
    LazyLock::new(|| Attribute::new("stop-requested").writes_require_lock());
static STOP_WAKE: LazyLock<ChannelMap<bool>> = LazyLock::new(|| {
    ChannelMap::new("stop-wake").publishes_require_attribute_lock(&STOP_REQUESTED)
});
static DONE: LazyLock<Channel<Lane>> = LazyLock::new(|| Channel::new("lane-done"));

pub const REQUEST_STOP: Rpc<(), ()> = Rpc::new("RequestStop");

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct Collection {
    pub collection_id: String,
    pub total_boxes: u16,
}

#[derive(Clone, Copy, Debug, Deserialize, Serialize)]
pub enum Lane {
    Ocr,
    ColorCorrection,
}

impl Lane {
    pub fn key(self) -> &'static str {
        match self {
            Self::Ocr => "ocr",
            Self::ColorCorrection => "color-correction",
        }
    }

    fn progress(self) -> &'static Attribute<Progress> {
        match self {
            Self::Ocr => &OCR,
            Self::ColorCorrection => &COLOR,
        }
    }

    fn finish(self, context: &mut Context, progress: Progress) -> HandlerResult<()> {
        self.progress().set(context, progress)?;
        DONE.publish(context, self)
    }
}

#[derive(Clone, Debug, Default, Deserialize, Serialize)]
pub struct Progress {
    pub boxes_done: u16,
    #[serde(flatten)]
    pub phase: Phase,
}

#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(tag = "status", rename_all = "snake_case")]
pub enum Phase {
    #[default]
    Ready,
    Processing {
        box_number: u16,
    },
    CoolingDown,
    Finished,
    StoppedEarly,
    Failed {
        box_number: u16,
        error: String,
    },
}

#[derive(Default)]
pub struct DigitizationFlow {
    begin: BeginDigitization,
    await_box: AwaitBox,
    process_box: ProcessBox,
    record_failure: RecordBoxFailure,
    finish: FinishDigitization,
}

impl DigitizationFlow {
    pub fn with_services(services: Services) -> Self {
        Self {
            process_box: ProcessBox {
                services: Some(services),
            },
            ..Self::default()
        }
    }

    fn request_stop(&self, context: &mut Context) -> HandlerResult<()> {
        if !STOP_REQUESTED.get(context)?.unwrap_or(false) {
            STOP_REQUESTED.set(context, true)?;
            STOP_WAKE.publish(context, Lane::Ocr.key(), true)?;
            STOP_WAKE.publish(context, Lane::ColorCorrection.key(), true)?;
        }
        Ok(())
    }
}

impl Flow for DigitizationFlow {
    type StartInput = ();

    fn steps(&self) -> StepList<'_, ()> {
        StepList::start(&self.begin)
            .and(&self.await_box)
            .and(&self.process_box)
            .and(&self.record_failure)
            .and(&self.finish)
    }

    fn persistence(&self) -> PersistenceSchema {
        PersistenceSchema::new()
            .attribute(&COLLECTION)
            .attribute(&OCR)
            .attribute(&COLOR)
            .attribute(&STOP_REQUESTED)
            .channel_map(&STOP_WAKE)
            .channel(&DONE)
    }

    fn rpcs(&self) -> RpcList<Self> {
        RpcList::new().procedure_without_input(
            REQUEST_STOP
                .lock(STOP_REQUESTED.lock())
                .lock(OCR.lock())
                .lock(COLOR.lock()),
            Self::request_stop,
        )
    }
}

fn admission_options(lane: Lane) -> StepOptions<Lane> {
    StepOptions::new().execute_lock(lane.progress().lock())
}

// dex:group group-id:start group-label:"Start digitization"
// dex:explanation text:"Start OCR and color correction concurrently and schedule the final join."
#[derive(Default)]
struct BeginDigitization;

impl Step for BeginDigitization {
    type Input = ();

    fn execute(&self, _context: &mut Context, (): ()) -> HandlerResult<StepDecision> {
        Ok(StepDecision::go_to_many([
            StepMovement::to_with_options(&AwaitBox, Lane::Ocr, admission_options(Lane::Ocr)),
            StepMovement::to_with_options(
                &AwaitBox,
                Lane::ColorCorrection,
                admission_options(Lane::ColorCorrection),
            ),
            StepMovement::to(&FinishDigitization, ()),
        ]))
    }
}

// dex:group group-id:process group-label:"Process boxes"
// dex:explanation text:"Wait between boxes and admit the next box only if stop has not been requested."
#[derive(Default)]
struct AwaitBox;

impl Step for AwaitBox {
    type Input = Lane;

    fn wait_for(&self, context: &mut Context, lane: Lane) -> HandlerResult<Wait> {
        let progress = lane.progress().get_required(context)?;
        if matches!(progress.phase, Phase::CoolingDown) {
            return Ok(Wait::any_of([
                Timer::by_duration(BOX_PAUSE).with_id("box-pause"),
                STOP_WAKE.for_one(lane.key()),
            ]));
        }
        Ok(Wait::skip_immediately())
    }

    fn execute(&self, context: &mut Context, lane: Lane) -> HandlerResult<StepDecision> {
        let collection = COLLECTION.get_required(context)?;
        let mut progress = lane.progress().get_required(context)?;
        if progress.boxes_done == collection.total_boxes {
            progress.phase = Phase::Finished;
        } else if STOP_REQUESTED.get_required(context)? {
            progress.phase = Phase::StoppedEarly;
        } else {
            let box_number = progress.boxes_done + 1;
            progress.phase = Phase::Processing { box_number };
            lane.progress().set(context, progress)?;
            return Ok(StepDecision::go_to(
                &ProcessBox::default(),
                BoxWork { lane, box_number },
            ));
        }
        lane.finish(context, progress)?;
        Ok(StepDecision::dead_end())
    }
}

#[derive(Clone, Debug, Deserialize, Serialize)]
struct BoxWork {
    lane: Lane,
    box_number: u16,
}

// dex:group group-id:process group-label:"Process boxes"
// dex:explanation text:"Process the admitted box and record its completion before scheduling more work."
#[derive(Default)]
struct ProcessBox {
    services: Option<Services>,
}

impl Step for ProcessBox {
    type Input = BoxWork;

    fn options(&self) -> StepOptions<BoxWork> {
        StepOptions::new()
            .execute_durability(StepDurability::Sync)
            .execute_method_timeout(Duration::from_secs(23 * 60))
            .heartbeat_timeout(Duration::from_secs(24 * 60))
            .execute_retry(RetryPolicy::new().maximum_attempts(5))
            .on_execute_failure_proceed_to(&RecordBoxFailure)
    }

    fn execute(&self, context: &mut Context, work: BoxWork) -> HandlerResult<StepDecision> {
        let collection = COLLECTION.get_required(context)?;
        let services = self.services.as_ref().ok_or_else(|| {
            HandlerError::new("MissingServices", "the worker has no service configuration")
        })?;
        services.process(work.lane, &collection.collection_id, work.box_number)?;

        let mut progress = Progress {
            boxes_done: work.box_number,
            phase: Phase::CoolingDown,
        };
        if work.box_number == collection.total_boxes {
            progress.phase = Phase::Finished;
            work.lane.finish(context, progress)?;
            return Ok(StepDecision::dead_end());
        }
        work.lane.progress().set(context, progress)?;
        Ok(StepDecision::go_to_many([StepMovement::to_with_options(
            &AwaitBox,
            work.lane,
            admission_options(work.lane),
        )]))
    }
}

// dex:group group-id:process group-label:"Process boxes"
// dex:explanation text:"Record which box failed after the service retry budget was exhausted."
#[derive(Default)]
struct RecordBoxFailure;

impl Step for RecordBoxFailure {
    type Input = BoxWork;

    fn execute(&self, context: &mut Context, work: BoxWork) -> HandlerResult<StepDecision> {
        let failure = context.recovery_error().ok_or_else(|| {
            HandlerError::new("MissingRecoveryError", "the box failure detail is missing")
        })?;
        let mut progress = work.lane.progress().get_required(context)?;
        progress.phase = Phase::Failed {
            box_number: work.box_number,
            error: format!("{}: {}", failure.error_type(), failure.detail()),
        };
        work.lane.finish(context, progress)?;
        Ok(StepDecision::dead_end())
    }
}

// dex:group group-id:finish group-label:"Finish digitization"
// dex:explanation text:"Close the run once both OCR and color correction are terminal."
#[derive(Default)]
struct FinishDigitization;

impl Step for FinishDigitization {
    type Input = ();

    fn wait_for(&self, _context: &mut Context, (): ()) -> HandlerResult<Wait> {
        Ok(Wait::until(DONE.for_n(2)))
    }

    fn execute(&self, context: &mut Context, (): ()) -> HandlerResult<StepDecision> {
        let ocr = OCR.get_required(context)?;
        let color = COLOR.get_required(context)?;
        if matches!(ocr.phase, Phase::Failed { .. }) || matches!(color.phase, Phase::Failed { .. })
        {
            return Ok(StepDecision::force_fail(
                "A service failed to confirm completion of a box. See the lane status.",
            ));
        }
        Ok(StepDecision::graceful_complete(true))
    }
}
