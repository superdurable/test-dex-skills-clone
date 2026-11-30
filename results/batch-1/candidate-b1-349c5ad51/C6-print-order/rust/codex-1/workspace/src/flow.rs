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
pub enum OrderState {
    Rendering,
    Ready(PackingSummary),
    Failed { failed_positions: Vec<usize> },
}
#[derive(Clone, Debug, Serialize, Deserialize)]
struct BranchInput {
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

pub static STATE: LazyLock<Attribute<OrderState>> = LazyLock::new(|| Attribute::new("order-state"));
static RENDERS: LazyLock<Join<BranchResult>> = LazyLock::new(|| Join::new("photo-renders"));

#[derive(Default)]
pub struct OrderFlow {
    start: StartOrder,
    render: RenderPhoto,
    failed: RenderFailed,
    pack: PackOrder,
}
impl Flow for OrderFlow {
    type StartInput = Order;
    fn steps(&self) -> StepList<'_, Order> {
        StepList::start(&self.start)
            .and(&self.render)
            .and(&self.failed)
            .and(&self.pack)
    }
    fn persistence(&self) -> PersistenceSchema {
        PersistenceSchema::new().attribute(&STATE).join(&RENDERS)
    }
}

// dex:group group-id:intake group-label:"Intake"
// dex:explanation text:"Validate the order and start each photo render."
#[derive(Default)]
struct StartOrder;
impl Step for StartOrder {
    type Input = Order;
    fn execute(&self, ctx: &mut Context, order: Order) -> HandlerResult<StepDecision> {
        if order.photos.is_empty()
            || order.photos.len() > 200
            || order.photos.iter().any(|p| {
                p.photo_id.trim().is_empty()
                    || p.print_size.trim().is_empty()
                    || p.paper_type.trim().is_empty()
            })
        {
            return Ok(StepDecision::force_fail(
                "Order must contain 1 to 200 complete photos",
            ));
        }
        STATE.set(ctx, OrderState::Rendering)?;
        let branches = order
            .photos
            .into_iter()
            .enumerate()
            .map(|(position, photo)| {
                Box::new(move |round: &JoinRound| {
                    StepMovement::to(
                        &RenderPhoto,
                        BranchInput {
                            position,
                            photo,
                            round: round.clone(),
                        },
                    )
                }) as Box<dyn FnOnce(&JoinRound) -> StepMovement>
            })
            .collect();
        let movements = RENDERS.fork(ctx, branches, |round| StepMovement::to(&PackOrder, round))?;
        Ok(StepDecision::go_to_many(movements))
    }
}

// dex:group group-id:render group-label:"Render"
// dex:explanation text:"Render one photo with an independent retry budget."
#[derive(Default)]
struct RenderPhoto;
impl Step for RenderPhoto {
    type Input = BranchInput;
    fn options(&self) -> StepOptions<BranchInput> {
        StepOptions::new()
            .execute_method_timeout(Duration::from_secs(600))
            .execute_retry(RetryPolicy::new().total_duration(Duration::from_secs(3600)))
            .on_execute_failure_proceed_to(&RenderFailed)
    }
    fn execute(&self, ctx: &mut Context, input: BranchInput) -> HandlerResult<StepDecision> {
        // A real renderer must honor this stable key and reconcile uncertain outcomes.
        let key = format!("{}:{}:{}", ctx.flow_id(), ctx.run_id(), input.position);
        let result = render_photo(&input.photo, &key);
        RENDERS.end_branch(
            ctx,
            &input.round,
            BranchResult {
                position: input.position,
                photo: input.photo,
                result: Some(result),
            },
        )
    }
}
fn render_photo(photo: &Photo, _idempotency_key: &str) -> String {
    format!(
        "rendered:{}:{}:{}",
        photo.photo_id, photo.print_size, photo.paper_type
    )
}

// dex:group group-id:render group-label:"Render"
// dex:explanation text:"Record a photo whose render retries were exhausted."
#[derive(Default)]
struct RenderFailed;
impl Step for RenderFailed {
    type Input = BranchInput;
    fn execute(&self, ctx: &mut Context, input: BranchInput) -> HandlerResult<StepDecision> {
        RENDERS.end_branch(
            ctx,
            &input.round,
            BranchResult {
                position: input.position,
                photo: input.photo,
                result: None,
            },
        )
    }
}

// dex:group group-id:packing group-label:"Packing"
// dex:explanation text:"Wait for every photo and prepare the packing summary."
#[derive(Default)]
struct PackOrder;
impl Step for PackOrder {
    type Input = JoinRound;
    fn wait_for(&self, _ctx: &mut Context, round: JoinRound) -> HandlerResult<Wait> {
        Ok(Wait::until(RENDERS.for_all_branches(&round)))
    }
    fn execute(&self, ctx: &mut Context, round: JoinRound) -> HandlerResult<StepDecision> {
        let mut results = RENDERS.branch_results(ctx, &round)?;
        results.sort_by_key(|r| r.position);
        let failed_positions: Vec<_> = results
            .iter()
            .filter(|r| r.result.is_none())
            .map(|r| r.position)
            .collect();
        if !failed_positions.is_empty() {
            STATE.set(ctx, OrderState::Failed { failed_positions })?;
            return Ok(StepDecision::force_fail(
                "One or more photo renders exhausted their retries",
            ));
        }
        let photos: Vec<_> = results
            .into_iter()
            .map(|r| RenderResult {
                position: r.position,
                photo: r.photo,
                result: r.result.expect("checked above"),
            })
            .collect();
        let summary = PackingSummary {
            photo_count: photos.len(),
            photos,
        };
        STATE.set(ctx, OrderState::Ready(summary.clone()))?;
        Ok(StepDecision::graceful_complete(summary))
    }
}
