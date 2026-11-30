//! Fake OCR and color correction services that return fixed results.
//!
//! The real clients block and cannot see the handler's cancellation, so each call takes a client
//! timeout. The fakes answer at once and ignore it.

use std::time::Duration;

#[derive(Clone, Copy, Debug, Default)]
pub struct FakeOcrService;

impl FakeOcrService {
    /// Recognizes one box; the real service ignores a repeated reference, this fake does not.
    pub fn recognize_box(
        &self,
        reference: &str,
        collection_id: &str,
        box_number: u32,
        _timeout: Duration,
    ) -> u32 {
        println!("OCR {reference}: collection {collection_id}, box {box_number}");
        300
    }
}

#[derive(Clone, Copy, Debug, Default)]
pub struct FakeColorCorrectionService;

impl FakeColorCorrectionService {
    /// Cleans up one box; the real service ignores a repeated reference, this fake does not.
    pub fn clean_up_box(
        &self,
        reference: &str,
        collection_id: &str,
        box_number: u32,
        _timeout: Duration,
    ) -> u32 {
        println!("color correction {reference}: collection {collection_id}, box {box_number}");
        300
    }
}
