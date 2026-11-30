//! Stand-ins for the external OCR and color correction services.
//! They return fixed results and never touch a network. A real client would
//! send `idempotency_key` so a retried call does not process a box twice, and
//! would take 5 to 20 minutes per box (the Step timeout allows for that).

#[allow(dead_code)]
pub struct BoxOutcome {
    pub pages: u32,
}

pub fn recognize_text(_collection_id: &str, _box_index: u32, _idempotency_key: &str) -> Result<BoxOutcome, String> {
    Ok(BoxOutcome { pages: 300 })
}

pub fn correct_colors(_collection_id: &str, _box_index: u32, _idempotency_key: &str) -> Result<BoxOutcome, String> {
    Ok(BoxOutcome { pages: 300 })
}
