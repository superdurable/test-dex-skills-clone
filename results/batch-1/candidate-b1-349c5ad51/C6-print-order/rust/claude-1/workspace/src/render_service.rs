//! Stand-in for the external render service. It returns a fixed result and calls nothing.

use crate::print_order::PhotoSpec;

/// Renders one photo. `idempotency_key` is stable across retries of the same photo, so a real
/// service could deduplicate repeated attempts. This stub always succeeds with a fixed reference.
pub fn render_photo(idempotency_key: &str, photo: &PhotoSpec) -> Result<String, String> {
    Ok(format!("render://{idempotency_key}/{}", photo.photo_id))
}
