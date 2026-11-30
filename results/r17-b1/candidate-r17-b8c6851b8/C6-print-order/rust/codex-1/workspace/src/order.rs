use std::{sync::LazyLock, time::Duration};

use dex_sdk::{
    Context, Flow, HandlerError, HandlerResult, Join, JoinRound, PersistenceSchema, RetryPolicy,
    Step, StepDecision, StepList, StepMovement, StepOptions, Wait,
};
use serde::{Deserialize, Serialize};

use crate::render::{RenderResult, RenderService};

pub const MAX_PHOTOS: usize = 200;
const RETRY_WINDOW: Duration = Duration::from_secs(60 * 60);
const RENDER_ATTEMPT_TIMEOUT: Duration = Duration::from_secs(320);

static PHOTO_RESULTS: LazyLock<Join<PhotoReport>> = LazyLock::new(|| Join::new("photo-results"));

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct Photo {
    pub photo_id: String,
    pub print_size: String,
    pub paper_type: String,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct Order {
    pub order_number: String,
    pub photos: Vec<Photo>,
}

impl Order {
    pub fn validate(&self) -> Result<(), String> {
        if self.order_number.trim().is_empty() {
            return Err("order_number must be nonempty".into());
        }
        if !(1..=MAX_PHOTOS).contains(&self.photos.len()) {
            return Err(format!("an order must contain 1 to {MAX_PHOTOS} photos"));
        }
        for (index, photo) in self.photos.iter().enumerate() {
            if [&photo.photo_id, &photo.print_size, &photo.paper_type]
                .iter()
                .any(|value| value.trim().is_empty())
            {
                return Err(format!(
                    "photo at line {} requires photo_id, print_size, and paper_type",
                    index + 1
                ));
            }
        }
        Ok(())
    }
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct PackingSummary {
    pub photo_count: usize,
    pub photos: Vec<RenderResult>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
struct RenderLine {
    round: JoinRound,
    line_index: usize,
    order_number: String,
    photo: Photo,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
struct PhotoReport {
    line_index: usize,
    outcome: Result<RenderResult, String>,
}

#[derive(Default)]
pub struct PrintOrder {
    dispatch: DispatchPhotos,
    render: RenderPhoto,
    record_failure: RecordRenderFailure,
    pack: PackOrder,
}

impl PrintOrder {
    pub fn with_service(service: RenderService) -> Self {
        Self {
            render: RenderPhoto {
                service: Some(service),
            },
            ..Self::default()
        }
    }
}

impl Flow for PrintOrder {
    type StartInput = Order;

    fn steps(&self) -> StepList<'_, Order> {
        StepList::start(&self.dispatch)
            .and(&self.render)
            .and(&self.record_failure)
            .and(&self.pack)
    }

    fn persistence(&self) -> PersistenceSchema {
        PersistenceSchema::new().join(&PHOTO_RESULTS)
    }
}

// dex:group group-id:rendering group-label:"Rendering"
// dex:explanation text:"Schedule all photo lines and the packing step together."
#[derive(Default)]
struct DispatchPhotos {
    render: RenderPhoto,
}

impl Step for DispatchPhotos {
    type Input = Order;

    fn execute(&self, context: &mut Context, order: Order) -> HandlerResult<StepDecision> {
        if let Err(message) = order.validate() {
            return Ok(StepDecision::force_fail(message));
        }
        let branches = order
            .photos
            .into_iter()
            .enumerate()
            .map(|(line_index, photo)| {
                let order_number = order.order_number.clone();
                Box::new(move |round: &JoinRound| {
                    StepMovement::to(
                        &self.render,
                        RenderLine {
                            round: round.clone(),
                            line_index,
                            order_number,
                            photo,
                        },
                    )
                }) as Box<dyn FnOnce(&JoinRound) -> StepMovement>
            })
            .collect();
        let movements = PHOTO_RESULTS.fork(context, branches, |round| {
            StepMovement::to(&PackOrder, round)
        })?;
        Ok(StepDecision::go_to_many(movements))
    }
}

// dex:group group-id:rendering group-label:"Rendering"
// dex:explanation text:"Render one photo with an independent retry window."
#[derive(Default)]
struct RenderPhoto {
    service: Option<RenderService>,
}

impl Step for RenderPhoto {
    type Input = RenderLine;

    fn options(&self) -> StepOptions<RenderLine> {
        StepOptions::new()
            .execute_method_timeout(RENDER_ATTEMPT_TIMEOUT)
            .heartbeat_timeout(RENDER_ATTEMPT_TIMEOUT)
            .execute_retry(RetryPolicy::new().total_duration(RETRY_WINDOW))
            .on_execute_failure_proceed_to(&RecordRenderFailure)
    }

    fn execute(&self, context: &mut Context, line: RenderLine) -> HandlerResult<StepDecision> {
        let service = self
            .service
            .as_ref()
            .ok_or_else(|| HandlerError::new("MissingRenderService", "render service missing"))?;
        let result = service.render(&line.order_number, &line.photo)?;
        PHOTO_RESULTS.end_branch(
            context,
            &line.round,
            PhotoReport {
                line_index: line.line_index,
                outcome: Ok(result),
            },
        )
    }
}

// dex:group group-id:rendering group-label:"Rendering"
// dex:explanation text:"Record a photo that could not be rendered within its retry window."
#[derive(Default)]
struct RecordRenderFailure;

impl Step for RecordRenderFailure {
    type Input = RenderLine;

    fn execute(&self, context: &mut Context, line: RenderLine) -> HandlerResult<StepDecision> {
        let message = format!(
            "line {} (photo {}) exhausted its render retries",
            line.line_index + 1,
            line.photo.photo_id
        );
        PHOTO_RESULTS.end_branch(
            context,
            &line.round,
            PhotoReport {
                line_index: line.line_index,
                outcome: Err(message),
            },
        )
    }
}

// dex:group group-id:packing group-label:"Packing"
// dex:explanation text:"Wait for every photo, then finish the order with its packing summary."
#[derive(Default)]
struct PackOrder;

impl Step for PackOrder {
    type Input = JoinRound;

    fn wait_for(&self, _context: &mut Context, round: JoinRound) -> HandlerResult<Wait> {
        Ok(Wait::until(PHOTO_RESULTS.for_all_branches(&round)))
    }

    fn execute(&self, context: &mut Context, round: JoinRound) -> HandlerResult<StepDecision> {
        let mut reports = PHOTO_RESULTS.branch_results(context, &round)?;
        reports.sort_unstable_by_key(|report| report.line_index);
        let photo_count = round.branch_count;
        if reports.len() != photo_count
            || reports
                .iter()
                .enumerate()
                .any(|(index, report)| index != report.line_index)
        {
            return Ok(StepDecision::force_fail(
                "incomplete or duplicate photo reports",
            ));
        }
        let mut photos = Vec::with_capacity(photo_count);
        for report in reports {
            match report.outcome {
                Ok(result) => photos.push(result),
                Err(message) => return Ok(StepDecision::force_fail(message)),
            }
        }
        Ok(StepDecision::graceful_complete(PackingSummary {
            photo_count,
            photos,
        }))
    }
}
