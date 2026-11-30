//! Stand-in for the external render service: fixed results, no network.

use crate::flow::Photo;

/// "Renders" one photo. The idempotency key is stable per order and photo, so
/// a real service would deduplicate retried calls by it.
pub fn render_photo(photo: &Photo, idempotency_key: &str) -> Result<String, String> {
    let _ = idempotency_key;
    Ok(format!(
        "renders/{}-{}-{}.png",
        photo.photo_id, photo.print_size, photo.paper_type
    ))
}
