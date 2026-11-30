//! PrintOrderFlow: render every photo of an order at the same time, then pack the order.

use std::sync::LazyLock;
use std::time::Duration;

use dex_sdk::{
    Context, Flow, HandlerResult, Join, JoinRound, PersistenceSchema, RetryPolicy, Step,
    StepDecision, StepList, StepMovement, StepOptions, Wait,
};
use serde::{Deserialize, Serialize};

use crate::render_service::{FakeRenderService, Photo, RenderResult};

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct PrintOrder {
    pub order_number: String,
    pub photos: Vec<Photo>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct PhotoRenderJob {
    pub order_number: String,
    pub photo: Photo,
    pub round: JoinRound,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct PackingSummary {
    pub photo_count: usize,
    pub results: Vec<RenderResult>,
}

static PHOTOS_RENDERED: LazyLock<Join<RenderResult>> =
    LazyLock::new(|| Join::new("photos-rendered"));

// dex:group group-id:render group-label:"Render"
// dex:explanation text:"Start one render per photo and the packing Step in one decision."
#[derive(Default)]
pub struct StartRendering;

impl Step for StartRendering {
    type Input = PrintOrder;

    fn step_type(&self) -> &'static str {
        "StartRendering"
    }

    fn execute(&self, context: &mut Context, order: PrintOrder) -> HandlerResult<StepDecision> {
        let order_number = order.order_number;
        let branches = order
            .photos
            .into_iter()
            .map(|photo| {
                let order_number = order_number.clone();
                Box::new(move |round: &JoinRound| {
                    StepMovement::to(
                        &RenderPhoto,
                        PhotoRenderJob {
                            order_number,
                            photo,
                            round: round.clone(),
                        },
                    )
                }) as Box<dyn FnOnce(&JoinRound) -> StepMovement>
            })
            .collect();
        let movements = PHOTOS_RENDERED.fork(context, branches, |round| {
            StepMovement::to(&PackOrder, round)
        })?;
        Ok(StepDecision::go_to_many(movements))
    }
}

// dex:group group-id:render group-label:"Render"
// dex:explanation text:"Render one photo and report its result once."
#[derive(Default)]
pub struct RenderPhoto;

impl Step for RenderPhoto {
    type Input = PhotoRenderJob;

    fn step_type(&self) -> &'static str {
        "RenderPhoto"
    }

    // A failed render retries only this photo, for up to an hour.
    fn options(&self) -> StepOptions<PhotoRenderJob> {
        // A render can run silently for minutes, so the attempt budget covers it.
        StepOptions::new()
            .execute_method_timeout(Duration::from_secs(10 * 60))
            .heartbeat_timeout(Duration::from_secs(10 * 60))
            .execute_retry(
                RetryPolicy::new()
                    .initial_interval(Duration::from_secs(10))
                    .backoff_coefficient(2.0)
                    .maximum_interval(Duration::from_secs(5 * 60))
                    .total_duration(Duration::from_secs(60 * 60)),
            )
    }

    fn execute(&self, context: &mut Context, job: PhotoRenderJob) -> HandlerResult<StepDecision> {
        let result = FakeRenderService.render(&job.order_number, &job.photo);
        PHOTOS_RENDERED.end_branch(context, &job.round, result)
    }
}

// dex:group group-id:pack group-label:"Pack"
// dex:explanation text:"Wait for every photo, then finish the order with the packing summary."
#[derive(Default)]
pub struct PackOrder;

impl Step for PackOrder {
    type Input = JoinRound;

    fn step_type(&self) -> &'static str {
        "PackOrder"
    }

    fn wait_for(&self, _context: &mut Context, round: JoinRound) -> HandlerResult<Wait> {
        Ok(Wait::until(PHOTOS_RENDERED.for_all_branches(&round)))
    }

    fn execute(&self, context: &mut Context, round: JoinRound) -> HandlerResult<StepDecision> {
        let results = PHOTOS_RENDERED.branch_results(context, &round)?;
        Ok(StepDecision::graceful_complete(PackingSummary {
            photo_count: results.len(),
            results,
        }))
    }
}

pub struct PrintOrderFlow {
    start_rendering: StartRendering,
    render_photo: RenderPhoto,
    pack_order: PackOrder,
}

impl PrintOrderFlow {
    pub fn new() -> Self {
        Self {
            start_rendering: StartRendering,
            render_photo: RenderPhoto,
            pack_order: PackOrder,
        }
    }
}

impl Flow for PrintOrderFlow {
    type StartInput = PrintOrder;

    fn flow_type(&self) -> &'static str {
        "PrintOrderFlow"
    }

    fn steps(&self) -> StepList<'_, PrintOrder> {
        StepList::start(&self.start_rendering)
            .and(&self.render_photo)
            .and(&self.pack_order)
    }

    fn persistence(&self) -> PersistenceSchema {
        PersistenceSchema::new().join(&PHOTOS_RENDERED)
    }
}
