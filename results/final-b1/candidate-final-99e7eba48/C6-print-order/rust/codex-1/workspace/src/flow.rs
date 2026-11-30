use dex_sdk::{
    Attribute, Context, Flow, HandlerResult, Join, JoinRound, PersistenceSchema, RetryPolicy, Step,
    StepDecision, StepList, StepMovement, StepOptions, Wait,
};
use serde::{Deserialize, Serialize};
use std::{sync::LazyLock, time::Duration};

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Photo {
    pub photo_id: String,
    pub print_size: String,
    pub paper_type: String,
}
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Order {
    pub photos: Vec<Photo>,
}
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct RenderResult {
    pub position: usize,
    pub photo: Photo,
    pub result: String,
}
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct PackingSummary {
    pub photo_count: usize,
    pub photos: Vec<RenderResult>,
}
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(tag = "status", rename_all = "lowercase")]
pub enum OrderState {
    Rendering,
    Ready { summary: PackingSummary },
    Failed { failed_positions: Vec<usize> },
}
#[derive(Clone, Debug, Serialize, Deserialize)]
struct Branch {
    position: usize,
    photo: Photo,
    round: JoinRound,
}
#[derive(Clone, Debug, Serialize, Deserialize)]
struct BranchResult {
    position: usize,
    photo: Photo,
    result: Option<String>,
}
static RESULTS: LazyLock<Join<BranchResult>> = LazyLock::new(|| Join::new("photo-results"));
pub static STATE: LazyLock<Attribute<OrderState>> = LazyLock::new(|| Attribute::new("order-state"));

#[derive(Default)]
pub struct PrintOrder {
    split: ScheduleRenders,
    render: RenderPhoto,
    failed: RecordRenderFailure,
    pack: PackOrder,
}
impl Flow for PrintOrder {
    type StartInput = Order;
    fn steps(&self) -> StepList<'_, Order> {
        StepList::start(&self.split)
            .and(&self.render)
            .and(&self.failed)
            .and(&self.pack)
    }
    fn persistence(&self) -> PersistenceSchema {
        PersistenceSchema::new().attribute(&STATE).join(&RESULTS)
    }
}

// dex:group group-id:render group-label:"Render"
// dex:explanation text:"Schedule one independent render for each photo."
#[derive(Default)]
struct ScheduleRenders;
impl Step for ScheduleRenders {
    type Input = Order;
    fn execute(&self, context: &mut Context, order: Order) -> HandlerResult<StepDecision> {
        if order.photos.is_empty()
            || order.photos.len() > 200
            || order.photos.iter().any(|p| {
                p.photo_id.trim().is_empty()
                    || p.print_size.trim().is_empty()
                    || p.paper_type.trim().is_empty()
            })
        {
            return Ok(StepDecision::force_fail(
                "Order must contain 1 to 200 photos with nonempty fields",
            ));
        }
        STATE.set(context, OrderState::Rendering)?;
        let branches = order
            .photos
            .into_iter()
            .enumerate()
            .map(|(position, photo)| {
                Box::new(move |round: &JoinRound| {
                    StepMovement::to(
                        &RenderPhoto,
                        Branch {
                            position,
                            photo,
                            round: round.clone(),
                        },
                    )
                }) as Box<dyn FnOnce(&JoinRound) -> StepMovement>
            })
            .collect();
        let movements = RESULTS.fork(context, branches, |round| {
            StepMovement::to(&PackOrder, round)
        })?;
        Ok(StepDecision::go_to_many(movements))
    }
}

// Fixed stand-in for the render service. A real service must use an idempotency key
// derived from the stable order ID and position, and reconcile uncertain outcomes.
fn render_photo(photo: &Photo) -> Result<String, std::io::Error> {
    Ok(format!(
        "rendered:{}:{}:{}",
        photo.photo_id, photo.print_size, photo.paper_type
    ))
}

// dex:group group-id:render group-label:"Render"
// dex:explanation text:"Render one photo with its own retry budget."
#[derive(Default)]
struct RenderPhoto;
impl Step for RenderPhoto {
    type Input = Branch;
    fn options(&self) -> StepOptions<Branch> {
        StepOptions::new()
            .execute_method_timeout(Duration::from_secs(600))
            .heartbeat_timeout(Duration::from_secs(600))
            .execute_retry(RetryPolicy::new().total_duration(Duration::from_secs(3600)))
            .on_execute_failure_proceed_to(&RecordRenderFailure)
    }
    fn execute(&self, context: &mut Context, branch: Branch) -> HandlerResult<StepDecision> {
        let result = render_photo(&branch.photo).map_err(dex_sdk::HandlerError::from_error)?;
        RESULTS.end_branch(
            context,
            &branch.round,
            BranchResult {
                position: branch.position,
                photo: branch.photo,
                result: Some(result),
            },
        )
    }
}

// dex:group group-id:render group-label:"Render"
// dex:explanation text:"Record an exhausted render without stopping other photos."
#[derive(Default)]
struct RecordRenderFailure;
impl Step for RecordRenderFailure {
    type Input = Branch;
    fn execute(&self, context: &mut Context, branch: Branch) -> HandlerResult<StepDecision> {
        RESULTS.end_branch(
            context,
            &branch.round,
            BranchResult {
                position: branch.position,
                photo: branch.photo,
                result: None,
            },
        )
    }
}

// dex:group group-id:pack group-label:"Pack"
// dex:explanation text:"Wait for every photo and prepare the packing summary."
#[derive(Default)]
struct PackOrder;
impl Step for PackOrder {
    type Input = JoinRound;
    fn wait_for(&self, _: &mut Context, round: JoinRound) -> HandlerResult<Wait> {
        Ok(Wait::until(RESULTS.for_all_branches(&round)))
    }
    fn execute(&self, context: &mut Context, round: JoinRound) -> HandlerResult<StepDecision> {
        let mut results = RESULTS.branch_results(context, &round)?;
        results.sort_by_key(|r| r.position);
        let failed_positions = results
            .iter()
            .filter(|r| r.result.is_none())
            .map(|r| r.position)
            .collect::<Vec<_>>();
        if !failed_positions.is_empty() {
            STATE.set(context, OrderState::Failed { failed_positions })?;
            return Ok(StepDecision::force_fail(
                "One or more photos exhausted their render retries",
            ));
        }
        let photos: Vec<_> = results
            .into_iter()
            .map(|r| RenderResult {
                position: r.position,
                photo: r.photo,
                result: r.result.unwrap(),
            })
            .collect();
        let summary = PackingSummary {
            photo_count: photos.len(),
            photos,
        };
        STATE.set(
            context,
            OrderState::Ready {
                summary: summary.clone(),
            },
        )?;
        Ok(StepDecision::graceful_complete(summary))
    }
}
