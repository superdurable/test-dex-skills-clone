//! SubmitDocumentFlow: one short run per submission (its Flow ID is the submission number). It
//! offers the document to the customer's account and retries durably until the account accepts it.

use std::sync::Arc;
use std::time::Duration;

use dex_sdk::{
    Client, Context, Flow, HandlerError, HandlerResult, IdReusePolicy, RetryPolicy, SdkError,
    StartFlowOptions, Step, StepDecision, StepList, StepOptions,
};

use crate::translation_document::{choose_vendor_account_flow_id, TranslationDocument};
use crate::vendor_account_flow::{VendorAccountFlow, OFFER_DOCUMENT};

const DAY: Duration = Duration::from_secs(24 * 60 * 60);

#[derive(Default)]
pub struct SubmitDocumentFlow {
    offer_to_account: OfferToAccount,
}

impl SubmitDocumentFlow {
    /// The Worker's instance; the Client's registry may use `SubmitDocumentFlow::default()`.
    pub fn new(client: Arc<Client>) -> Self {
        Self {
            offer_to_account: OfferToAccount {
                client: Some(client),
            },
        }
    }
}

impl Flow for SubmitDocumentFlow {
    type StartInput = TranslationDocument;

    fn steps(&self) -> StepList<'_, Self::StartInput> {
        StepList::start(&self.offer_to_account)
    }
}

// dex:group group-id:offer group-label:"Offer to account"
// dex:explanation text:"Offer the document to its customer's account, opening the account when it is not running."
#[derive(Default)]
struct OfferToAccount {
    client: Option<Arc<Client>>,
}

impl Step for OfferToAccount {
    type Input = TranslationDocument;

    fn options(&self) -> StepOptions<Self::Input> {
        // A refusal is an error, so Dex backs off and offers again, across Worker restarts.
        StepOptions::new().execute_retry(
            RetryPolicy::new()
                .initial_interval(Duration::from_secs(30))
                .backoff_coefficient(2.0)
                .maximum_interval(Duration::from_secs(15 * 60))
                .maximum_attempts(0)
                .total_duration(DAY * 365),
        )
    }

    fn execute(&self, _context: &mut Context, document: Self::Input) -> HandlerResult<StepDecision> {
        let client = self
            .client
            .as_ref()
            .ok_or_else(|| HandlerError::new("TranslationAccounts", "Dex client is not initialized"))?;
        let account_flow_id = choose_vendor_account_flow_id(&document.customer_id);
        let accepted = match client.invoke_rpc(account_flow_id, OFFER_DOCUMENT, document.clone()) {
            Ok(accepted) => accepted,
            Err(SdkError::FlowNotFound { .. } | SdkError::FlowNotActiveOrNotFound { .. }) => {
                // The account is closed: open a new run with this document as its first waiting document.
                // A lost start race fails with FlowAlreadyStarted, and the retry reaches the RPC.
                let options =
                    StartFlowOptions::new().id_reuse_policy(IdReusePolicy::AllowIfNotRunning);
                client
                    .start_flow_with_options(
                        &VendorAccountFlow::default(),
                        account_flow_id,
                        document,
                        options,
                    )
                    .map_err(HandlerError::from_error)?;
                true
            }
            Err(error) => return Err(HandlerError::from_error(error)),
        };
        if !accepted {
            return Err(HandlerError::new(
                "TranslationAccounts",
                format!("account {account_flow_id} refused the document; it is offered again later"),
            ));
        }
        Ok(StepDecision::graceful_complete(account_flow_id.to_string()))
    }
}
