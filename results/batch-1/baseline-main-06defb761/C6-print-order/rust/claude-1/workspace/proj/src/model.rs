use serde::{Deserialize, Serialize};

pub const MAX_PHOTOS: usize = 200;

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct Photo {
    pub photo_id: String,
    pub print_size: String,
    pub paper_type: String,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct PrintOrder {
    pub order_id: String,
    pub photos: Vec<Photo>,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub enum RenderResult {
    Rendered { output: String },
    Failed { reason: String },
}

/// One photo's render result. `index` is the photo's position in the order.
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct PhotoRender {
    pub index: usize,
    pub photo_id: String,
    pub result: RenderResult,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
pub struct PackingSummary {
    pub order_id: String,
    pub photo_count: usize,
    pub renders: Vec<PhotoRender>,
}

/// What shop staff read: the status and, once ready, the packing summary.
#[derive(Clone, Debug, PartialEq)]
pub struct OrderView {
    pub status: String,
    pub packing_summary: Option<PackingSummary>,
}

pub const STATUS_RENDERING: &str = "rendering";
pub const STATUS_READY: &str = "ready";
pub const STATUS_RENDER_FAILED: &str = "render-failed";
pub const STATUS_REJECTED: &str = "rejected";
