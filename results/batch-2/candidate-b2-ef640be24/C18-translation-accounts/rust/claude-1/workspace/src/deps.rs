use std::sync::Arc;

use dex_sdk::{Client, HandlerError, HandlerResult};

use crate::vendor::Vendor;

/// Constructor-injected dependencies of Flows and Steps. The Client-only Registry is built
/// with `detached`, because the Client needs a Registry before it can exist.
#[derive(Clone)]
pub struct Deps {
    client: Option<Arc<Client>>,
    pub vendor: Arc<dyn Vendor>,
}

impl Deps {
    pub fn detached(vendor: Arc<dyn Vendor>) -> Self {
        Self { client: None, vendor }
    }
    pub fn attached(client: Arc<Client>, vendor: Arc<dyn Vendor>) -> Self {
        Self { client: Some(client), vendor }
    }
    pub fn client(&self) -> HandlerResult<&Arc<Client>> {
        self.client
            .as_ref()
            .ok_or_else(|| HandlerError::new("ClientNotWired", "Flow built without a Client"))
    }
}
