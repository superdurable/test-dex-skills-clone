use std::{sync::LazyLock, time::Duration};

use dex_sdk::{
    Attribute, Channel, Context, Flow, HandlerError, HandlerResult, Join, JoinRound,
    PersistenceSchema, RetryPolicy, Rpc, RpcList, RpcResult, Step, StepDecision, StepDurability,
    StepList, StepMovement, StepOptions, Timer, Wait,
};
use serde::{Deserialize, Serialize};

use crate::services::Services;

pub(crate) static COLLECTION: LazyLock<Attribute<Collection>> =
    LazyLock::new(|| Attribute::new("collection"));
pub(crate) static STOP_REQUESTED: LazyLock<Attribute<bool>> =
    LazyLock::new(|| Attribute::new("stop-requested"));
pub(crate) static OCR: LazyLock<Attribute<Progress>> =
    LazyLock::new(|| Attribute::new("ocr-progress"));
pub(crate) static COLOR: LazyLock<Attribute<Progress>> =
    LazyLock::new(|| Attribute::new("color-progress"));
pub(crate) static OUTCOME: LazyLock<Attribute<Summary>> =
    LazyLock::new(|| Attribute::new("outcome"));
static STOP_OCR: LazyLock<Channel<bool>> = LazyLock::new(|| Channel::new("stop-ocr"));
static STOP_COLOR: LazyLock<Channel<bool>> = LazyLock::new(|| Channel::new("stop-color"));
static LANES_FINISHED: LazyLock<Join<Progress>> = LazyLock::new(|| Join::new("lanes-finished"));

pub(crate) const REQUEST_STOP: Rpc<String, bool> = Rpc::new("RequestStop");

#[derive(Clone, Debug, Deserialize, Serialize)]
pub(crate) struct Collection {
    pub(crate) collection_id: String,
    pub(crate) box_count: u32,
    pub(crate) cooldown_seconds: u64,
    pub(crate) wait_before_first_box: bool,
}

#[derive(Clone, Copy, Debug, Deserialize, Serialize)]
pub(crate) enum Lane {
    Ocr,
    Color,
}

impl Lane {
    fn progress(self) -> &'static Attribute<Progress> {
        match self {
            Self::Ocr => &OCR,
            Self::Color => &COLOR,
        }
    }

    fn stop_signal(self) -> &'static Channel<bool> {
        match self {
            Self::Ocr => &STOP_OCR,
            Self::Color => &STOP_COLOR,
        }
    }

    pub(crate) fn service_path(self) -> &'static str {
        match self {
            Self::Ocr => "ocr/boxes",
            Self::Color => "color-correction/boxes",
        }
    }
}

#[derive(Clone, Debug, Default, Deserialize, Serialize)]
pub(crate) struct Progress {
    pub(crate) boxes_done: u32,
    pub(crate) active_box: Option<u32>,
    pub(crate) stopped_early: bool,
    pub(crate) completed: bool,
    pub(crate) error: Option<String>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub(crate) struct Summary {
    pub(crate) collection_id: String,
    pub(crate) box_count: u32,
    pub(crate) ocr: Progress,
    pub(crate) color_correction: Progress,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
struct BoxWork {
    lane: Lane,
    round: JoinRound,
    box_number: u32,
}

#[derive(Default)]
pub(crate) struct Digitization {
    open: OpenCollection,
    admit: AdmitBox,
    process: DigitizeBox,
    record_failure: RecordBoxFailure,
    finish: CloseCollection,
}

impl Digitization {
    pub(crate) fn with_services(services: Services) -> Self {
        Self {
            process: DigitizeBox {
                services: Some(services),
            },
            ..Self::default()
        }
    }

    fn request_stop(
        &self,
        context: &mut Context,
        run_id: String,
    ) -> HandlerResult<RpcResult<bool>> {
        if context.run_id() != run_id {
            return Ok(RpcResult::new(false));
        }
        if !STOP_REQUESTED.get(context)?.unwrap_or_default() {
            STOP_REQUESTED.set(context, true)?;
            STOP_OCR.publish(context, true)?;
            STOP_COLOR.publish(context, true)?;
        }
        Ok(RpcResult::new(true))
    }
}

impl Flow for Digitization {
    type StartInput = Collection;

    fn steps(&self) -> StepList<'_, Self::StartInput> {
        StepList::start(&self.open)
            .and(&self.admit)
            .and(&self.process)
            .and(&self.record_failure)
            .and(&self.finish)
    }

    fn persistence(&self) -> PersistenceSchema {
        PersistenceSchema::new()
            .attribute(&COLLECTION)
            .attribute(&STOP_REQUESTED)
            .attribute(&OCR)
            .attribute(&COLOR)
            .attribute(&OUTCOME)
            .channel(&STOP_OCR)
            .channel(&STOP_COLOR)
            .join(&LANES_FINISHED)
    }

    fn rpcs(&self) -> RpcList<Self> {
        RpcList::new().function(REQUEST_STOP.lock(STOP_REQUESTED.lock()), Self::request_stop)
    }
}

// dex:group group-id:collection group-label:"Collection"
// dex:explanation text:"Starts OCR and color correction independently."
#[derive(Default)]
struct OpenCollection;

impl Step for OpenCollection {
    type Input = Collection;

    fn execute(&self, context: &mut Context, _: Collection) -> HandlerResult<StepDecision> {
        let branches = [Lane::Ocr, Lane::Color]
            .into_iter()
            .map(|lane| {
                Box::new(move |round: &JoinRound| {
                    StepMovement::to(
                        &AdmitBox,
                        BoxWork {
                            lane,
                            round: round.clone(),
                            box_number: 1,
                        },
                    )
                }) as Box<dyn FnOnce(&JoinRound) -> StepMovement>
            })
            .collect();
        let movements = LANES_FINISHED.fork(context, branches, |round| {
            StepMovement::to(&CloseCollection, round.clone())
        })?;
        Ok(StepDecision::go_to_many(movements))
    }
}

// dex:group group-id:boxes group-label:"Box processing"
// dex:explanation text:"Waits out the cooldown or a stop signal and admits the next box."
#[derive(Default)]
struct AdmitBox;

impl Step for AdmitBox {
    type Input = BoxWork;

    fn options(&self) -> StepOptions<BoxWork> {
        StepOptions::new().execute_lock(STOP_REQUESTED.lock())
    }

    fn wait_for(&self, context: &mut Context, work: BoxWork) -> HandlerResult<Wait> {
        let collection = COLLECTION.get_required(context)?;
        if collection.box_count == 0 || (work.box_number == 1 && !collection.wait_before_first_box)
        {
            return Ok(Wait::skip_immediately());
        }
        Ok(Wait::any_of([
            work.lane.stop_signal().for_one(),
            Timer::by_duration(Duration::from_secs(collection.cooldown_seconds)),
        ]))
    }

    fn execute(&self, context: &mut Context, work: BoxWork) -> HandlerResult<StepDecision> {
        let attribute = work.lane.progress();
        let mut progress = attribute.get(context)?.unwrap_or_default();
        if progress.boxes_done == COLLECTION.get_required(context)?.box_count {
            progress.completed = true;
            attribute.set(context, progress.clone())?;
            return LANES_FINISHED.end_branch(context, &work.round, progress);
        }
        if STOP_REQUESTED.get(context)?.unwrap_or_default() {
            progress.stopped_early = true;
            attribute.set(context, progress.clone())?;
            return LANES_FINISHED.end_branch(context, &work.round, progress);
        }

        progress.active_box = Some(work.box_number);
        attribute.set(context, progress)?;
        Ok(StepDecision::go_to(&DigitizeBox::default(), work))
    }
}

// dex:group group-id:boxes group-label:"Box processing"
// dex:explanation text:"Sends one admitted box to its service and records confirmed completion."
#[derive(Default)]
struct DigitizeBox {
    services: Option<Services>,
}

impl Step for DigitizeBox {
    type Input = BoxWork;

    fn options(&self) -> StepOptions<BoxWork> {
        let attempt_timeout = Duration::from_secs(23 * 60);
        StepOptions::new()
            .execute_durability(StepDurability::Sync)
            .execute_method_timeout(attempt_timeout)
            .heartbeat_timeout(attempt_timeout)
            .execute_retry(RetryPolicy::new().total_duration(Duration::from_secs(4 * 3600)))
            .on_execute_failure_proceed_to(&RecordBoxFailure)
    }

    fn execute(&self, context: &mut Context, mut work: BoxWork) -> HandlerResult<StepDecision> {
        let collection = COLLECTION.get_required(context)?;
        let services = self
            .services
            .as_ref()
            .ok_or_else(|| HandlerError::new("ServiceConfiguration", "No service client"))?;

        if let Some(rejection) = services.process_box(work.lane, &collection, work.box_number)? {
            let progress = record_failed_box(context, &work, rejection)?;
            return LANES_FINISHED.end_branch(context, &work.round, progress);
        }

        let progress = Progress {
            boxes_done: work.box_number,
            completed: work.box_number == collection.box_count,
            ..Progress::default()
        };
        work.lane.progress().set(context, progress.clone())?;
        if progress.completed {
            return LANES_FINISHED.end_branch(context, &work.round, progress);
        }

        work.box_number += 1;
        Ok(StepDecision::go_to(&AdmitBox, work))
    }
}

// dex:group group-id:boxes group-label:"Box processing"
// dex:explanation text:"Records a service failure after retries are exhausted."
#[derive(Default)]
struct RecordBoxFailure;

impl Step for RecordBoxFailure {
    type Input = BoxWork;

    fn execute(&self, context: &mut Context, work: BoxWork) -> HandlerResult<StepDecision> {
        let detail = context
            .recovery_error()
            .map_or("Box completion could not be confirmed", |error| {
                error.detail()
            })
            .to_owned();
        let progress = record_failed_box(context, &work, detail)?;
        LANES_FINISHED.end_branch(context, &work.round, progress)
    }
}

fn record_failed_box(
    context: &mut Context,
    work: &BoxWork,
    error: String,
) -> HandlerResult<Progress> {
    let progress = Progress {
        boxes_done: work.box_number - 1,
        error: Some(error),
        ..Progress::default()
    };
    work.lane.progress().set(context, progress.clone())?;
    Ok(progress)
}

// dex:group group-id:collection group-label:"Collection"
// dex:explanation text:"Closes the digitization after both lanes report their final progress."
#[derive(Default)]
struct CloseCollection;

impl Step for CloseCollection {
    type Input = JoinRound;

    fn wait_for(&self, _: &mut Context, round: JoinRound) -> HandlerResult<Wait> {
        Ok(Wait::until(LANES_FINISHED.for_all_branches(&round)))
    }

    fn execute(&self, context: &mut Context, _: JoinRound) -> HandlerResult<StepDecision> {
        let collection = COLLECTION.get_required(context)?;
        let summary = Summary {
            collection_id: collection.collection_id,
            box_count: collection.box_count,
            ocr: OCR.get_required(context)?,
            color_correction: COLOR.get_required(context)?,
        };
        OUTCOME.set(context, summary.clone())?;
        if summary.ocr.error.is_some() || summary.color_correction.error.is_some() {
            return Ok(StepDecision::force_fail("A digitization service failed"));
        }
        Ok(StepDecision::graceful_complete(summary))
    }
}
