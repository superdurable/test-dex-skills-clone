use std::{
    sync::{Arc, LazyLock},
    time::Duration,
};

use dex_sdk::{
    Attribute, ChannelMap, Context, Flow, HandlerError, HandlerResult, PersistenceSchema,
    RetryPolicy, Rpc, RpcList, Step, StepDecision, StepDurability, StepList, StepMovement,
    StepOptions, Timer, Wait,
};
use serde::{Deserialize, Serialize};

use crate::services::Services;

const BOX_PAUSE: Duration = Duration::from_secs(60);
const ATTEMPT_TIMEOUT: Duration = Duration::from_secs(23 * 60);

pub static COLLECTION: LazyLock<Attribute<Collection>> =
    LazyLock::new(|| Attribute::new("collection"));
pub static OCR: LazyLock<Attribute<Progress>> = LazyLock::new(|| Attribute::new("ocr-progress"));
pub static COLOR_CORRECTION: LazyLock<Attribute<Progress>> =
    LazyLock::new(|| Attribute::new("color-correction-progress"));
pub static STOP_REQUESTED: LazyLock<Attribute<bool>> =
    LazyLock::new(|| Attribute::new("stop-requested"));
static STOP_NOTIFICATION: LazyLock<ChannelMap<bool>> =
    LazyLock::new(|| ChannelMap::new("stop-notification"));

pub const REQUEST_STOP: Rpc<(), ()> = Rpc::new("RequestStop");

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct Collection {
    pub collection_id: String,
    pub box_count: u16,
}

#[derive(Clone, Copy, Debug, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum WorkKind {
    Ocr,
    ColorCorrection,
}

impl WorkKind {
    fn key(self) -> &'static str {
        match self {
            Self::Ocr => "ocr",
            Self::ColorCorrection => "color-correction",
        }
    }

    fn progress(self) -> &'static Attribute<Progress> {
        match self {
            Self::Ocr => &OCR,
            Self::ColorCorrection => &COLOR_CORRECTION,
        }
    }
}

#[derive(Clone, Debug, Default, Deserialize, Serialize)]
pub struct Progress {
    pub boxes_done: u16,
    pub stopped_early: bool,
    pub finished: bool,
    pub failed_box: Option<u16>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
struct BoxWork {
    collection: Collection,
    kind: WorkKind,
    box_number: u16,
}

#[derive(Default)]
pub struct DigitizationFlow {
    launch_tracks: LaunchTracks,
    digitize_box: DigitizeBox,
    record_box_failure: RecordBoxFailure,
}

impl DigitizationFlow {
    pub fn with_services(services: Services) -> Self {
        Self {
            digitize_box: DigitizeBox {
                services: Some(Arc::new(services)),
            },
            ..Self::default()
        }
    }

    fn request_stop(&self, context: &mut Context) -> HandlerResult<()> {
        if !STOP_REQUESTED.get_required(context)? {
            STOP_REQUESTED.set(context, true)?;
            STOP_NOTIFICATION.publish(context, WorkKind::Ocr.key(), true)?;
            STOP_NOTIFICATION.publish(context, WorkKind::ColorCorrection.key(), true)?;
        }
        Ok(())
    }
}

impl Flow for DigitizationFlow {
    type StartInput = Collection;

    fn steps(&self) -> StepList<'_, Collection> {
        StepList::start(&self.launch_tracks)
            .and(&self.digitize_box)
            .and(&self.record_box_failure)
    }

    fn persistence(&self) -> PersistenceSchema {
        PersistenceSchema::new()
            .attribute(&COLLECTION)
            .attribute(&OCR)
            .attribute(&COLOR_CORRECTION)
            .attribute(&STOP_REQUESTED)
            .channel_map(&STOP_NOTIFICATION)
    }

    fn rpcs(&self) -> RpcList<Self> {
        RpcList::new()
            .procedure_without_input(REQUEST_STOP.lock(STOP_REQUESTED.lock()), Self::request_stop)
    }
}

// dex:group group-id:launch group-label:"Start digitization"
// dex:explanation text:"Starts OCR and color correction in parallel."
#[derive(Default)]
struct LaunchTracks;

impl Step for LaunchTracks {
    type Input = Collection;

    fn execute(
        &self,
        _context: &mut Context,
        collection: Collection,
    ) -> HandlerResult<StepDecision> {
        let ocr = BoxWork {
            collection: collection.clone(),
            kind: WorkKind::Ocr,
            box_number: 1,
        };
        let color = BoxWork {
            collection,
            kind: WorkKind::ColorCorrection,
            box_number: 1,
        };
        Ok(StepDecision::go_to_many([
            StepMovement::to(&DigitizeBox::default(), ocr),
            StepMovement::to(&DigitizeBox::default(), color),
        ]))
    }
}

// dex:group group-id:boxes group-label:"Digitize boxes"
// dex:explanation text:"Waits between boxes and records the result of one box in its track."
#[derive(Default)]
struct DigitizeBox {
    services: Option<Arc<Services>>,
}

impl Step for DigitizeBox {
    type Input = BoxWork;

    fn options(&self) -> StepOptions<BoxWork> {
        StepOptions::new()
            .execute_durability(StepDurability::Sync)
            .wait_for_durability(StepDurability::Sync)
            .execute_method_timeout(ATTEMPT_TIMEOUT)
            .heartbeat_timeout(ATTEMPT_TIMEOUT)
            .execute_retry(
                RetryPolicy::new()
                    .maximum_attempts(8)
                    .total_duration(Duration::from_secs(4 * 60 * 60)),
            )
            .on_execute_failure_proceed_to(&RecordBoxFailure)
    }

    fn wait_for(&self, _context: &mut Context, work: BoxWork) -> HandlerResult<Wait> {
        if work.box_number == 1 {
            return Ok(Wait::skip_immediately());
        }
        Ok(Wait::any_of([
            Timer::by_duration(BOX_PAUSE),
            STOP_NOTIFICATION.for_one(work.kind.key()),
        ]))
    }

    fn execute(&self, context: &mut Context, mut work: BoxWork) -> HandlerResult<StepDecision> {
        let progress_attr = work.kind.progress();

        // The first Execute attempt's snapshot is the admission decision.
        // Retries retain that snapshot, so a stop cannot abandon an admitted box.
        if STOP_REQUESTED.get_required(context)? {
            let mut progress = progress_attr.get_required(context)?;
            progress.stopped_early = true;
            progress.finished = true;
            progress_attr.set(context, progress)?;
            return Ok(StepDecision::graceful_complete(()));
        }

        let services = self.services.as_ref().ok_or_else(|| {
            HandlerError::new("MissingServices", "provider client is unavailable")
        })?;
        let reference = format!(
            "{}-{}-{}",
            context.flow_id(),
            work.kind.key(),
            work.box_number
        );
        tracing::info!(
            flow_id = context.flow_id(),
            run_id = context.run_id(),
            reference,
            "Submitting box"
        );
        services
            .digitize(
                work.kind,
                &reference,
                &work.collection.collection_id,
                work.box_number,
            )
            .map_err(|error| {
                tracing::warn!(
                    flow_id = context.flow_id(), run_id = context.run_id(),
                    reference, %error, "Box request failed"
                );
                HandlerError::new("BoxRequestFailed", error.to_string())
            })?;

        let finished = work.box_number == work.collection.box_count;
        progress_attr.set(
            context,
            Progress {
                boxes_done: work.box_number,
                finished,
                ..Progress::default()
            },
        )?;
        if finished {
            return Ok(StepDecision::graceful_complete(()));
        }
        work.box_number += 1;
        Ok(StepDecision::go_to(self, work))
    }
}

// dex:group group-id:boxes group-label:"Digitize boxes"
// dex:explanation text:"Records the box whose provider result could not be confirmed after retries."
#[derive(Default)]
struct RecordBoxFailure;

impl Step for RecordBoxFailure {
    type Input = BoxWork;

    fn execute(&self, context: &mut Context, work: BoxWork) -> HandlerResult<StepDecision> {
        let attr = work.kind.progress();
        let mut progress = attr.get_required(context)?;
        progress.failed_box = Some(work.box_number);
        progress.finished = true;
        attr.set(context, progress)?;
        Ok(StepDecision::graceful_complete(()))
    }
}
