//! Stand-in for the vendor translation service. It returns fixed results and calls nothing.

use crate::model::Document;

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum VendorStatus {
    Running,
    Done,
    Failed,
}

/// Hands a document to the vendor account. The ticket derives from the translation number, so
/// repeating the call returns the same ticket.
pub fn submit_to_vendor(account: u8, translation_id: &str, _document: &Document) -> String {
    format!("vendor-{account}-{translation_id}")
}

/// Fixed answers, chosen by the document's content reference: `pending:` documents never
/// finish, `reject:` documents fail, everything else is finished at once.
pub fn check_vendor_translation(_ticket: &str, document: &Document) -> VendorStatus {
    if document.content_ref.starts_with("pending:") {
        VendorStatus::Running
    } else if document.content_ref.starts_with("reject:") {
        VendorStatus::Failed
    } else {
        VendorStatus::Done
    }
}

/// Where the vendor put the translated document.
pub fn vendor_result_ref(ticket: &str) -> String {
    format!("{ticket}/translated")
}
