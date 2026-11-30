use std::sync::LazyLock;
use std::time::Duration;

use dex_sdk::*;
use serde::{Deserialize, Serialize};

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct Photo {
    pub photo_id: String,
    pub print_size: String,
    pub paper_type: String,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct PrintOrder {
    pub order_number: String,
    pub photos: Vec<Photo>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct PhotoResult {
    pub index: usize,
    pub photo_id: String,
    pub rendered_file: String,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct PackingSummary {
    pub order_number: String,
    pub photo_count: usize,
    pub photos: Vec<PhotoResult>,
}

/// "rendering", "ready" or "failed: <reason>".
pub static ORDER_STATUS: LazyLock<Attribute<String>> =
    LazyLock::new(|| Attribute::new("order-status"));
pub static PACKING_SUMMARY: LazyLock<Attribute<PackingSummary>> =
    LazyLock::new(|| Attribute::new("packing-summary"));
pub static PHOTO_RENDERED: LazyLock<Join<PhotoResult>> =
    LazyLock::new(|| Join::new("photo-rendered"));

#[derive(Default)]
pub struct PrintOrderFlow {
    accept: AcceptOrder,
    render: RenderPhoto,
    failed: RenderPhotoFailed,
    complete: CompleteOrder,
}

impl Flow for PrintOrderFlow {
    type StartInput = PrintOrder;

    fn steps(&self) -> StepList<'_, Self::StartInput> {
        StepList::start(&self.accept)
            .and(&self.render)
            .and(&self.failed)
            .and(&self.complete)
    }

    fn persistence(&self) -> PersistenceSchema {
        PersistenceSchema::new()
            .attribute(&ORDER_STATUS)
            .attribute(&PACKING_SUMMARY)
            .join(&PHOTO_RENDERED)
    }
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct RenderInput {
    pub order_number: String,
    pub index: usize,
    pub photo: Photo,
    pub round: JoinRound,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct CompleteInput {
    pub order_number: String,
    pub round: JoinRound,
}

// dex:group group-id:accept group-label:"Accept"
// dex:explanation text:"Starts rendering every photo of the order at the same time."
#[derive(Default)]
struct AcceptOrder;

impl Step for AcceptOrder {
    type Input = PrintOrder;

    fn execute(&self, context: &mut Context, order: PrintOrder) -> HandlerResult<StepDecision> {
        ORDER_STATUS.set(context, "rendering".to_string())?;
        let number = order.order_number.clone();
        let builders = order
            .photos
            .into_iter()
            .enumerate()
            .map(|(index, photo)| {
                let order_number = number.clone();
                Box::new(move |round: &JoinRound| {
                    StepMovement::to(
                        &RenderPhoto,
                        RenderInput { order_number, index, photo, round: round.clone() },
                    )
                }) as Box<dyn FnOnce(&JoinRound) -> StepMovement>
            })
            .collect();
        let movements = PHOTO_RENDERED.fork(context, builders, |round| {
            StepMovement::to(&CompleteOrder, CompleteInput { order_number: number, round })
        })?;
        Ok(StepDecision::go_to_many(movements))
    }
}

// dex:group group-id:render group-label:"Render"
// dex:explanation text:"Renders one photo; retried alone for up to an hour."
#[derive(Default)]
struct RenderPhoto;

impl Step for RenderPhoto {
    type Input = RenderInput;

    fn options(&self) -> StepOptions<Self::Input> {
        StepOptions::new()
            .execute_method_timeout(Duration::from_secs(6 * 60))
            .heartbeat_timeout(Duration::from_secs(6 * 60))
            .execute_retry(
                RetryPolicy::new()
                    .initial_interval(Duration::from_secs(2))
                    .maximum_interval(Duration::from_secs(60))
                    .total_duration(Duration::from_secs(3600)),
            )
            .on_execute_failure_proceed_to(&RenderPhotoFailed)
    }

    fn execute(&self, context: &mut Context, input: RenderInput) -> HandlerResult<StepDecision> {
        let base = std::env::var("DEX_TEST_SERVICES_URL")
            .map_err(|e| HandlerError::from_error(e))?;
        let agent = ureq::AgentBuilder::new()
            .timeout(Duration::from_secs(5 * 60 + 30))
            .build();
        // Rendering the same photo again is harmless, so a repeat is safe.
        let response: serde_json::Value = agent
            .post(&format!("{}/render/photos", base.trim_end_matches('/')))
            .send_json(serde_json::json!({
                "order_number": input.order_number,
                "photo_id": input.photo.photo_id,
                "print_size": input.photo.print_size,
                "paper_type": input.photo.paper_type,
            }))
            .map_err(|e| HandlerError::from_error(e))?
            .into_json()
            .map_err(|e| HandlerError::from_error(e))?;
        let rendered_file = response["rendered_file"]
            .as_str()
            .ok_or_else(|| HandlerError::new("RenderResponse", "missing rendered_file"))?
            .to_string();
        PHOTO_RENDERED.end_branch(
            context,
            &input.round,
            PhotoResult { index: input.index, photo_id: input.photo.photo_id, rendered_file },
        )
    }
}

// dex:group group-id:render group-label:"Render"
// dex:explanation text:"Fails the order when a photo could not be rendered within the retry hour."
#[derive(Default)]
struct RenderPhotoFailed;

impl Step for RenderPhotoFailed {
    type Input = RenderInput;

    fn execute(&self, context: &mut Context, input: RenderInput) -> HandlerResult<StepDecision> {
        let reason = format!("photo {} could not be rendered", input.photo.photo_id);
        ORDER_STATUS.set(context, format!("failed: {reason}"))?;
        Ok(StepDecision::force_fail(reason))
    }
}

// dex:group group-id:pack group-label:"Pack"
// dex:explanation text:"Waits for every photo, then finishes the order with its packing summary."
#[derive(Default)]
struct CompleteOrder;

impl Step for CompleteOrder {
    type Input = CompleteInput;

    fn wait_for(&self, _context: &mut Context, input: CompleteInput) -> HandlerResult<Wait> {
        Ok(Wait::until(PHOTO_RENDERED.for_all_branches(&input.round)))
    }

    fn execute(&self, context: &mut Context, input: CompleteInput) -> HandlerResult<StepDecision> {
        let mut photos = PHOTO_RENDERED.branch_results(context, &input.round)?;
        photos.sort_by_key(|p| p.index);
        let summary = PackingSummary {
            order_number: input.order_number,
            photo_count: photos.len(),
            photos,
        };
        PACKING_SUMMARY.set(context, summary.clone())?;
        ORDER_STATUS.set(context, "ready".to_string())?;
        Ok(StepDecision::graceful_complete(summary))
    }
}

pub fn create_registry() -> SdkResult<Registry> {
    Registry::new().register(PrintOrderFlow::default())
}
