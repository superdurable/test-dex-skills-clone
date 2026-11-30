//! Digitization of a scanned-page collection: OCR and color correction run as two
//! independent sequential loops (one Step execution per box) inside one Flow.
pub mod digitization;
pub mod runtime;
