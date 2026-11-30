//! Stand-ins for the external OCR and color correction services.
//! They return fixed results; real services take 5 to 20 minutes per box.
//! A real implementation must be idempotent per (collection, box): Dex may
//! repeat a call after a Worker failure.

use std::time::Duration;

/// Longest time one real service call may take per box.
pub const SERVICE_BOX_MAX_DURATION: Duration = Duration::from_secs(20 * 60);

pub fn recognize_text(_collection_id: &str, box_index: u32) -> Result<String, String> {
    Ok(format!("ocr-result-box-{box_index}"))
}

pub fn correct_colors(_collection_id: &str, box_index: u32) -> Result<String, String> {
    Ok(format!("color-result-box-{box_index}"))
}
