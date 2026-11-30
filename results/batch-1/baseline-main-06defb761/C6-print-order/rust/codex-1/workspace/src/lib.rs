use dex_sdk::{
    Attribute, Context, Flow, HandlerResult, Join, JoinRound, PersistenceSchema, RetryPolicy, Step,
    StepDecision, StepList, StepMovement, StepOptions, Wait,
};
use serde::{Deserialize, Serialize};
use std::{sync::LazyLock, time::Duration};

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct Photo {
    pub photo_id: String,
    pub print_size: String,
    pub paper_type: String,
}
#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct Order {
    pub photos: Vec<Photo>,
}
#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct RenderResult {
    pub index: usize,
    pub photo: Photo,
    pub result: String,
}
#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct PackingSummary {
    pub photo_count: usize,
    pub photos: Vec<RenderResult>,
}
#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(tag = "status", rename_all = "snake_case")]
pub enum OrderState {
    Rendering,
    Ready { summary: PackingSummary },
}

pub static STATE: LazyLock<Attribute<OrderState>> = LazyLock::new(|| Attribute::new("order-state"));
static RENDERED: LazyLock<Join<RenderResult>> = LazyLock::new(|| Join::new("rendered-photos"));

#[derive(Default)]
pub struct OrderFlow {
    start: Start,
    render: Render,
    failed: RenderFailed,
    pack: Pack,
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
        PersistenceSchema::new().attribute(&STATE).join(&RENDERED)
    }
}
#[derive(Default)]
struct Start;
impl Step for Start {
    type Input = Order;
    fn execute(&self, ctx: &mut Context, order: Order) -> HandlerResult<StepDecision> {
        // The controller validates this invariant before starting the Flow.
        if !(1..=200).contains(&order.photos.len()) {
            return Ok(StepDecision::force_fail(
                "order must contain 1 to 200 photos",
            ));
        }
        let branches = order
            .photos
            .into_iter()
            .enumerate()
            .map(|(index, photo)| {
                Box::new(move |round: &JoinRound| {
                    StepMovement::to(
                        &Render,
                        RenderInput {
                            index,
                            photo,
                            round: round.clone(),
                        },
                    )
                }) as Box<dyn FnOnce(&JoinRound) -> StepMovement>
            })
            .collect();
        let movements = RENDERED.fork(ctx, branches, |round| StepMovement::to(&Pack, round))?;
        Ok(StepDecision::go_to_many(movements))
    }
}
#[derive(Clone, Debug, Deserialize, Serialize)]
struct RenderInput {
    index: usize,
    photo: Photo,
    round: JoinRound,
}
#[derive(Default)]
struct Render;
impl Step for Render {
    type Input = RenderInput;
    fn options(&self) -> StepOptions<Self::Input> {
        StepOptions::new()
            .execute_method_timeout(Duration::from_secs(600))
            .heartbeat_timeout(Duration::from_secs(600))
            .on_execute_failure_proceed_to(&RenderFailed)
            .execute_retry(
                RetryPolicy::new()
                    .initial_interval(Duration::from_secs(2))
                    .maximum_interval(Duration::from_secs(60))
                    .total_duration(Duration::from_secs(3600)),
            )
    }
    fn execute(&self, ctx: &mut Context, input: RenderInput) -> HandlerResult<StepDecision> {
        let result = render_photo(&input.photo)?;
        RENDERED.end_branch(
            ctx,
            &input.round,
            RenderResult {
                index: input.index,
                photo: input.photo,
                result,
            },
        )
    }
}
// Stand-in for the render service. A real service must use a stable idempotency
// key for the order and photo index, and bound its call by the attempt deadline.
fn render_photo(_photo: &Photo) -> HandlerResult<String> {
    Ok("rendered".to_owned())
}
#[derive(Default)]
struct RenderFailed;
impl Step for RenderFailed {
    type Input = RenderInput;
    fn execute(&self, _: &mut Context, _: RenderInput) -> HandlerResult<StepDecision> {
        // Leave the join pending; other render branches continue independently.
        Ok(StepDecision::dead_end())
    }
}
#[derive(Default)]
struct Pack;
impl Step for Pack {
    type Input = JoinRound;
    fn wait_for(&self, _: &mut Context, round: JoinRound) -> HandlerResult<Wait> {
        Ok(Wait::until(RENDERED.for_all_branches(&round)))
    }
    fn execute(&self, ctx: &mut Context, round: JoinRound) -> HandlerResult<StepDecision> {
        let mut photos = RENDERED.branch_results(ctx, &round)?;
        photos.sort_by_key(|photo| photo.index);
        let summary = PackingSummary {
            photo_count: photos.len(),
            photos,
        };
        STATE.set(
            ctx,
            OrderState::Ready {
                summary: summary.clone(),
            },
        )?;
        Ok(StepDecision::graceful_complete(summary))
    }
}
