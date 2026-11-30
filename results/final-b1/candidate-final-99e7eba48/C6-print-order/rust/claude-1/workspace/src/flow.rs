//! PrintOrderFlow: one Flow per order. Every photo renders in its own parallel
//! Step execution with its own retries; a Join releases the order when all
//! photos have reported exactly once.

use std::sync::LazyLock;
use std::time::Duration;

use dex_sdk::{
    Attribute, Context, Flow, HandlerError, HandlerResult, Join, JoinRound, PersistenceSchema,
    Registry, RetryPolicy, SdkResult, Step, StepDecision, StepList, StepMovement, StepOptions,
    Wait,
};
use serde::{Deserialize, Serialize};

use crate::render_service;

pub const MAX_PHOTOS: usize = 200;

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct Photo {
    pub photo_id: String,
    pub print_size: String,
    pub paper_type: String,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct PrintOrderRequest {
    pub order_id: String,
    pub photos: Vec<Photo>,
}

/// One photo's outcome. `rendered` is true with the file in `detail`, or false
/// with the failure reason after retries ran out.
#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct PhotoRenderResult {
    pub position: usize,
    pub photo_id: String,
    pub rendered: bool,
    pub detail: String,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct PackingSummary {
    pub order_id: String,
    pub photo_count: usize,
    pub results: Vec<PhotoRenderResult>,
}

/// Shop-facing state: `rendering`, `ready`, or `failed: ...`.
pub static ORDER_STATUS: LazyLock<Attribute<String>> =
    LazyLock::new(|| Attribute::new("order-status"));
/// Written once, when the order is ready.
pub static PACKING_SUMMARY: LazyLock<Attribute<PackingSummary>> =
    LazyLock::new(|| Attribute::new("packing-summary"));
static PHOTO_RENDERED: LazyLock<Join<PhotoRenderResult>> =
    LazyLock::new(|| Join::new("photo-rendered"));

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct RenderPhotoInput {
    pub order_id: String,
    pub position: usize,
    pub photo: Photo,
    pub round: JoinRound,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct AwaitInput {
    pub order_id: String,
    pub round: JoinRound,
}

#[derive(Default)]
pub struct PrintOrderFlow {
    start_rendering: StartPhotoRendering,
    render_photo: RenderPhoto,
    record_render_failure: RecordRenderFailure,
    pack_order: PackOrder,
}

impl Flow for PrintOrderFlow {
    type StartInput = PrintOrderRequest;

    fn steps(&self) -> StepList<'_, Self::StartInput> {
        StepList::start(&self.start_rendering)
            .and(&self.render_photo)
            .and(&self.record_render_failure)
            .and(&self.pack_order)
    }

    fn persistence(&self) -> PersistenceSchema {
        PersistenceSchema::new()
            .attribute(&ORDER_STATUS)
            .attribute(&PACKING_SUMMARY)
            .join(&PHOTO_RENDERED)
    }
}

pub fn create_registry() -> SdkResult<Registry> {
    Registry::new().register(PrintOrderFlow::default())
}

/// Fans out one RenderPhoto per photo and a PackOrder join.
#[derive(Default)]
struct StartPhotoRendering;

impl Step for StartPhotoRendering {
    type Input = PrintOrderRequest;

    fn execute(&self, context: &mut Context, order: Self::Input) -> HandlerResult<StepDecision> {
        if order.photos.is_empty() || order.photos.len() > MAX_PHOTOS {
            ORDER_STATUS.set(
                context,
                format!("failed: an order needs 1 to {MAX_PHOTOS} photos"),
            )?;
            return Ok(StepDecision::force_fail("invalid photo count"));
        }
        ORDER_STATUS.set(context, "rendering".to_string())?;
        let order_id = order.order_id;
        let branches: Vec<Box<dyn FnOnce(&JoinRound) -> StepMovement>> = order
            .photos
            .into_iter()
            .enumerate()
            .map(|(position, photo)| {
                let order_id = order_id.clone();
                Box::new(move |round: &JoinRound| {
                    StepMovement::to(
                        &RenderPhoto,
                        RenderPhotoInput { order_id, position, photo, round: round.clone() },
                    )
                }) as Box<dyn FnOnce(&JoinRound) -> StepMovement>
            })
            .collect();
        let movements = PHOTO_RENDERED.fork(context, branches, |round| {
            StepMovement::to(&PackOrder, AwaitInput { order_id: order_id.clone(), round })
        })?;
        Ok(StepDecision::go_to_many(movements))
    }
}

/// Renders one photo. Its retries never touch other photos. After about an
/// hour of failures the recovery Step reports a failed result.
#[derive(Default)]
struct RenderPhoto;

impl Step for RenderPhoto {
    type Input = RenderPhotoInput;

    fn options(&self) -> StepOptions<Self::Input> {
        StepOptions::new()
            .execute_method_timeout(Duration::from_secs(10 * 60))
            .heartbeat_timeout(Duration::from_secs(10 * 60))
            .execute_retry(
                RetryPolicy::new()
                    .initial_interval(Duration::from_secs(15))
                    .backoff_coefficient(2.0)
                    .maximum_interval(Duration::from_secs(5 * 60))
                    .maximum_attempts(20)
                    .total_duration(Duration::from_secs(60 * 60)),
            )
            .on_execute_failure_proceed_to(&RecordRenderFailure)
    }

    fn execute(&self, context: &mut Context, input: Self::Input) -> HandlerResult<StepDecision> {
        let key = format!("{}-photo-{}", context.flow_id(), input.position);
        let file = render_service::render_photo(&input.photo, &key)
            .map_err(|reason| HandlerError::new("RenderFailed", reason))?;
        let result = PhotoRenderResult {
            position: input.position,
            photo_id: input.photo.photo_id,
            rendered: true,
            detail: file,
        };
        PHOTO_RENDERED.end_branch(context, &input.round, result)
    }
}

/// Reached when retries run out: still reports the photo's single result, so
/// the order's join fires and other photos are unaffected.
#[derive(Default)]
struct RecordRenderFailure;

impl Step for RecordRenderFailure {
    type Input = RenderPhotoInput;

    fn execute(&self, context: &mut Context, input: Self::Input) -> HandlerResult<StepDecision> {
        let detail = context
            .recovery_error()
            .map(|failure| format!("{}: {}", failure.error_type(), failure.detail()))
            .unwrap_or_else(|| "render failed".to_string());
        let result = PhotoRenderResult {
            position: input.position,
            photo_id: input.photo.photo_id,
            rendered: false,
            detail,
        };
        PHOTO_RENDERED.end_branch(context, &input.round, result)
    }
}

/// Waits for every photo, then packs the order and finishes the Flow with the
/// packing summary (or fails it if any photo could not be rendered).
#[derive(Default)]
struct PackOrder;

impl Step for PackOrder {
    type Input = AwaitInput;

    fn wait_for(&self, _context: &mut Context, input: Self::Input) -> HandlerResult<Wait> {
        Ok(Wait::until(PHOTO_RENDERED.for_all_branches(&input.round)))
    }

    fn execute(&self, context: &mut Context, input: Self::Input) -> HandlerResult<StepDecision> {
        let mut results = PHOTO_RENDERED.branch_results(context, &input.round)?;
        results.sort_by_key(|result| result.position);
        let failed: Vec<String> = results
            .iter()
            .filter(|result| !result.rendered)
            .map(|result| result.photo_id.clone())
            .collect();
        if !failed.is_empty() {
            ORDER_STATUS.set(context, format!("failed: could not render {}", failed.join(", ")))?;
            return Ok(StepDecision::force_fail("some photos could not be rendered"));
        }
        let summary = PackingSummary {
            order_id: input.order_id,
            photo_count: results.len(),
            results,
        };
        PACKING_SUMMARY.set(context, summary.clone())?;
        ORDER_STATUS.set(context, "ready".to_string())?;
        Ok(StepDecision::force_complete(summary))
    }
}
