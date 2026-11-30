//! A fake translation vendor that returns a fixed result.

use crate::translation_document::TranslationDocument;

/// Submits one translation and returns the vendor job ID; the vendor deduplicates by the key.
pub fn translate_with_vendor(document: &TranslationDocument, idempotency_key: &str) -> String {
    format!("vendor-job-{idempotency_key}-{}", document.target_language)
}
