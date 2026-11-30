//! TranslateDocumentFlow: one tracked translation job, addressed by its own translation number.

use dex_sdk::{Context, Flow, HandlerResult, Step, StepDecision, StepList};

use crate::translation_document::{TranslatedDocument, TranslationDocument};
use crate::vendor_service::translate_with_vendor;

#[derive(Default)]
pub struct TranslateDocumentFlow {
    translate_with_vendor: TranslateWithVendor,
}

impl Flow for TranslateDocumentFlow {
    type StartInput = TranslationDocument;

    fn steps(&self) -> StepList<'_, Self::StartInput> {
        StepList::start(&self.translate_with_vendor)
    }
}

// dex:group group-id:translate group-label:"Translate"
// dex:explanation text:"Send the document to the vendor and complete with the vendor job."
#[derive(Default)]
struct TranslateWithVendor;

impl Step for TranslateWithVendor {
    type Input = TranslationDocument;

    fn execute(&self, _context: &mut Context, document: Self::Input) -> HandlerResult<StepDecision> {
        // The submission number is the vendor idempotency key: a retry, a repeated offer, or a restarted
        // child with the same Flow ID never sends one document twice or another document under its key.
        let vendor_job_id = translate_with_vendor(&document, &document.submission_number);
        Ok(StepDecision::graceful_complete(TranslatedDocument {
            submission_number: document.submission_number,
            vendor_job_id,
        }))
    }
}
