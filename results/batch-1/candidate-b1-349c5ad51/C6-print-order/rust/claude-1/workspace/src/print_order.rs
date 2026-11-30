//! Print order Flow: renders every photo of an order in parallel, then produces the packing summary.
//!
//! Lifecycle: `StartRenderingOrder` validates the order and forks one `RenderPhoto` branch per
//! photo plus the `PackOrder` join. Each branch retries on its own (up to one hour) and always
//! reports exactly one result to the Join, either rendered or failed after retries ran out.
//! `PackOrder` runs once all results are in.

use std::sync::LazyLock;
use std::time::Duration;

use dex_sdk::{
    Attribute, Context, Flow, HandlerError, HandlerResult, Join, JoinRound, PersistenceSchema,
    RetryPolicy, Step, StepDecision, StepList, StepMovement, StepOptions, Wait,
};
use serde::{Deserialize, Serialize};

use crate::render_service::render_photo;

pub const MAX_PHOTOS_PER_ORDER: usize = 200;
const RENDER_ATTEMPT_TIMEOUT: Duration = Duration::from_secs(15 * 60);
const RENDER_RETRY_BUDGET: Duration = Duration::from_secs(60 * 60);

// ---- Types -----------------------------------------------------------------------------------

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct PhotoSpec {
    pub photo_id: String,
    pub print_size: String,
    pub paper_type: String,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct PrintOrderRequest {
    pub order_id: String,
    pub photos: Vec<PhotoSpec>,
}

#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize)]
pub enum RenderOutcome {
    Rendered { render_ref: String },
    Failed { reason: String },
}

#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize)]
pub struct PhotoRenderResult {
    pub photo_id: String,
    pub outcome: RenderOutcome,
}

#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize)]
pub struct PackingSummary {
    pub photo_count: usize,
    pub results: Vec<PhotoRenderResult>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize, Serialize)]
pub enum OrderStatus {
    Rendering,
    Ready,
    /// At least one photo could not be rendered after retries; the order is not ready.
    RenderFailed,
    /// The order itself is invalid (photo count or duplicate photo IDs).
    Rejected,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct RenderPhotoInput {
    pub round: JoinRound,
    pub photo: PhotoSpec,
}

// ---- Persistence -----------------------------------------------------------------------------

pub static ORDER_STATUS: LazyLock<Attribute<OrderStatus>> =
    LazyLock::new(|| Attribute::new("order-status"));
pub static PACKING_SUMMARY: LazyLock<Attribute<PackingSummary>> =
    LazyLock::new(|| Attribute::new("packing-summary"));
/// One result per photo, reported by its branch exactly once.
pub static RENDER_RESULTS: LazyLock<Join<PhotoRenderResult>> =
    LazyLock::new(|| Join::new("render-results"));

// ---- Flow ------------------------------------------------------------------------------------

#[derive(Default)]
pub struct PrintOrderFlow {
    start_rendering_order: StartRenderingOrder,
    render_photo: RenderPhoto,
    record_render_failure: RecordRenderFailure,
    pack_order: PackOrder,
}

impl Flow for PrintOrderFlow {
    type StartInput = PrintOrderRequest;

    fn steps(&self) -> StepList<'_, Self::StartInput> {
        StepList::start(&self.start_rendering_order)
            .and(&self.render_photo)
            .and(&self.record_render_failure)
            .and(&self.pack_order)
    }

    fn persistence(&self) -> PersistenceSchema {
        PersistenceSchema::new()
            .attribute(&ORDER_STATUS)
            .attribute(&PACKING_SUMMARY)
            .join(&RENDER_RESULTS)
    }
}

// ---- Steps -----------------------------------------------------------------------------------

// dex:group group-id:intake group-label:"Intake"
// dex:explanation text:"Validate the order, mark it rendering and start one render per photo at the same time."
#[derive(Default)]
struct StartRenderingOrder;

impl Step for StartRenderingOrder {
    type Input = PrintOrderRequest;

    fn execute(&self, context: &mut Context, order: Self::Input) -> HandlerResult<StepDecision> {
        let mut ids: Vec<&str> = order.photos.iter().map(|p| p.photo_id.as_str()).collect();
        ids.sort_unstable();
        ids.dedup();
        let count = order.photos.len();
        if count == 0 || count > MAX_PHOTOS_PER_ORDER || ids.len() != count {
            ORDER_STATUS.set(context, OrderStatus::Rejected)?;
            return Ok(StepDecision::force_fail(format!(
                "order {} must list 1..={MAX_PHOTOS_PER_ORDER} photos with distinct IDs",
                order.order_id
            )));
        }
        ORDER_STATUS.set(context, OrderStatus::Rendering)?;
        let branches: Vec<Box<dyn FnOnce(&JoinRound) -> StepMovement>> = order
            .photos
            .into_iter()
            .map(|photo| {
                Box::new(move |round: &JoinRound| {
                    StepMovement::to(
                        &RenderPhoto,
                        RenderPhotoInput { round: round.clone(), photo },
                    )
                }) as Box<dyn FnOnce(&JoinRound) -> StepMovement>
            })
            .collect();
        let movements = RENDER_RESULTS.fork(context, branches, |round| {
            StepMovement::to(&PackOrder, round)
        })?;
        Ok(StepDecision::go_to_many(movements))
    }
}

// dex:group group-id:render group-label:"Render"
// dex:explanation text:"Render one photo. Retries only this photo for up to an hour, then hands over to failure recording."
#[derive(Default)]
struct RenderPhoto;

impl Step for RenderPhoto {
    type Input = RenderPhotoInput;

    fn options(&self) -> StepOptions<Self::Input> {
        StepOptions::new()
            .execute_method_timeout(RENDER_ATTEMPT_TIMEOUT)
            .execute_retry(
                RetryPolicy::new()
                    .initial_interval(Duration::from_secs(10))
                    .backoff_coefficient(2.0)
                    .maximum_interval(Duration::from_secs(5 * 60))
                    .total_duration(RENDER_RETRY_BUDGET),
            )
            .on_execute_failure_proceed_to(&RecordRenderFailure)
    }

    fn execute(&self, context: &mut Context, input: Self::Input) -> HandlerResult<StepDecision> {
        // Stable across retries of this photo, so the render service can deduplicate.
        let key = format!("{}-{}", context.flow_id(), input.photo.photo_id);
        let render_ref = render_photo(&key, &input.photo)
            .map_err(|reason| HandlerError::new("RenderFailed", reason))?;
        let result = PhotoRenderResult {
            photo_id: input.photo.photo_id,
            outcome: RenderOutcome::Rendered { render_ref },
        };
        RENDER_RESULTS.end_branch(context, &input.round, result)
    }
}

// dex:group group-id:render group-label:"Render"
// dex:explanation text:"Report a failed result for a photo whose retries ran out, so the order can still be packed."
#[derive(Default)]
struct RecordRenderFailure;

impl Step for RecordRenderFailure {
    type Input = RenderPhotoInput;

    fn execute(&self, context: &mut Context, input: Self::Input) -> HandlerResult<StepDecision> {
        let reason = context
            .recovery_error()
            .map(|e| format!("{}: {}", e.error_type(), e.detail()))
            .unwrap_or_else(|| "render failed".to_string());
        let result = PhotoRenderResult {
            photo_id: input.photo.photo_id,
            outcome: RenderOutcome::Failed { reason },
        };
        RENDER_RESULTS.end_branch(context, &input.round, result)
    }
}

// dex:group group-id:packing group-label:"Packing"
// dex:explanation text:"When every photo has a result, build the packing summary and finish the order with it."
#[derive(Default)]
struct PackOrder;

impl Step for PackOrder {
    type Input = JoinRound;

    fn wait_for(&self, _context: &mut Context, round: Self::Input) -> HandlerResult<Wait> {
        Ok(Wait::until(RENDER_RESULTS.for_all_branches(&round)))
    }

    fn execute(&self, context: &mut Context, round: Self::Input) -> HandlerResult<StepDecision> {
        let mut results = RENDER_RESULTS.branch_results(context, &round)?;
        results.sort_by(|a, b| a.photo_id.cmp(&b.photo_id));
        let all_rendered = results
            .iter()
            .all(|r| matches!(r.outcome, RenderOutcome::Rendered { .. }));
        let summary = PackingSummary { photo_count: results.len(), results };
        PACKING_SUMMARY.set(context, summary.clone())?;
        if all_rendered {
            ORDER_STATUS.set(context, OrderStatus::Ready)?;
            Ok(StepDecision::graceful_complete(summary))
        } else {
            ORDER_STATUS.set(context, OrderStatus::RenderFailed)?;
            Ok(StepDecision::force_fail("not every photo could be rendered"))
        }
    }
}
