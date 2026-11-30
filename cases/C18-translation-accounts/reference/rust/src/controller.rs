//! A minimal controller: submit documents, close an account's intake, and read each account's load.

use std::collections::BTreeMap;
use std::sync::Arc;

use dex_sdk::{
    BlobCache, BlobCacheConfig, Client, ClientOptions, Registry, SdkError, SdkResult, Worker,
    WorkerOptions,
};

use crate::submit_document_flow::SubmitDocumentFlow;
use crate::translate_document_flow::TranslateDocumentFlow;
use crate::translation_document::{TranslationDocument, VendorAccountLoad, VENDOR_ACCOUNT_FLOW_IDS};
use crate::vendor_account_flow::{VendorAccountFlow, CLOSE_INTAKE, DESCRIBE_ACCOUNT_LOAD};

pub struct DocumentSubmissionRequest {
    pub customer_id: String,
    pub document_name: String,
    pub target_language: String,
}

pub struct TranslationController {
    client: Arc<Client>,
}

impl TranslationController {
    pub fn new(client: Arc<Client>) -> Self {
        Self { client }
    }

    /// Returns the submission number at once; the submission Flow offers the document durably.
    pub fn submit_document(&self, request: DocumentSubmissionRequest) -> SdkResult<String> {
        let submission_number = format!("submission-{}", uuid::Uuid::new_v4());
        let document = TranslationDocument {
            submission_number: submission_number.clone(),
            customer_id: request.customer_id,
            document_name: request.document_name,
            target_language: request.target_language,
        };
        self.client
            .start_flow(&SubmitDocumentFlow::default(), &submission_number, document)?;
        Ok(submission_number)
    }

    /// Closes the account's current intake; the next document sent to it opens a new run.
    pub fn close_account_intake(&self, account_flow_id: &str) -> SdkResult<()> {
        self.client.invoke_rpc_without_input(account_flow_id, CLOSE_INTAKE)
    }

    /// Reads waiting and in-progress counts for every account; an account never opened reads as empty.
    pub fn describe_accounts(&self) -> SdkResult<BTreeMap<String, VendorAccountLoad>> {
        let mut loads = BTreeMap::new();
        for account_flow_id in VENDOR_ACCOUNT_FLOW_IDS {
            let load = match self
                .client
                .invoke_rpc_without_input(account_flow_id, DESCRIBE_ACCOUNT_LOAD)
            {
                Ok(load) => load,
                Err(SdkError::FlowNotFound { .. } | SdkError::FlowNotActiveOrNotFound { .. }) => {
                    VendorAccountLoad::default()
                }
                Err(error) => return Err(error),
            };
            loads.insert(account_flow_id.to_string(), load);
        }
        Ok(loads)
    }
}

/// Starts a Worker and returns the controller. Steps that use the Client get it through their Flow's constructor.
pub fn start_translation_application(
    server_address: &str,
) -> Result<(TranslationController, Worker), Box<dyn std::error::Error>> {
    let cache = Arc::new(BlobCache::open(BlobCacheConfig::new(
        ".dex-blob-cache/translation-accounts",
        1 << 28,
        0,
    )?)?);
    // The Client only needs the Flow types, so its registry holds client-less instances.
    let client_registry = Registry::new()
        .register(TranslateDocumentFlow::default())?
        .register(VendorAccountFlow::default())?
        .register(SubmitDocumentFlow::default())?;
    let client = Arc::new(Client::new(
        client_registry,
        Arc::clone(&cache),
        ClientOptions::new().server_address(server_address),
    ));
    let worker_registry = Registry::new()
        .register(TranslateDocumentFlow::default())?
        .register(VendorAccountFlow::new(Arc::clone(&client)))?
        .register(SubmitDocumentFlow::new(Arc::clone(&client)))?;
    let worker = Worker::new(
        worker_registry,
        cache,
        WorkerOptions::new().server_address(server_address),
    );
    worker.start()?;
    Ok((TranslationController::new(client), worker))
}

/// Walks through every user action once.
pub fn run_translation_demo(server_address: &str) -> Result<(), Box<dyn std::error::Error>> {
    let (controller, worker) = start_translation_application(server_address)?;
    let submission_number = controller.submit_document(DocumentSubmissionRequest {
        customer_id: "customer-17".to_string(),
        document_name: "contract.docx".to_string(),
        target_language: "de".to_string(),
    })?;
    println!("submission number {submission_number}");
    println!("account loads {:?}", controller.describe_accounts()?);
    controller.close_account_intake("vendor-account-0")?;
    println!("account loads after close {:?}", controller.describe_accounts()?);
    worker.stop();
    Ok(())
}
