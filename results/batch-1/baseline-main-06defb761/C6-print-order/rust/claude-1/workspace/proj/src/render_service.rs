//! Stand-in for the external render service. It returns fixed results and never calls a network.
//! A photo whose ID starts with `fail-` always fails, so the failure path can be exercised.

use crate::model::Photo;

/// Renders one photo. `idempotency_key` identifies the render across retries, so a real service
/// would return the earlier render instead of starting a second one.
pub fn render_photo(photo: &Photo, idempotency_key: &str) -> Result<String, String> {
    if photo.photo_id.starts_with("fail-") {
        return Err(format!("render service rejected photo {}", photo.photo_id));
    }
    Ok(format!(
        "renders/{idempotency_key}/{}-{}-{}.tif",
        photo.photo_id, photo.print_size, photo.paper_type
    ))
}
