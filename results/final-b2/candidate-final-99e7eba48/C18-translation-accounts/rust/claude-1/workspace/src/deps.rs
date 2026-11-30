use std::sync::Arc;

use dex_sdk::{Client, HandlerError, HandlerResult};

/// The Client a Step uses to reach other Flows. It is empty in the Registry that builds the
/// Client itself and set in the Registry the Worker runs.
#[derive(Clone, Default)]
pub struct ClientHandle(Option<Arc<Client>>);

impl ClientHandle {
    /// A handle without a Client, for Step values that only name a transition target.
    pub const EMPTY: ClientHandle = ClientHandle(None);

    pub fn new(client: Arc<Client>) -> Self {
        Self(Some(client))
    }

    pub fn get(&self) -> HandlerResult<&Client> {
        self.0
            .as_deref()
            .ok_or_else(|| HandlerError::new("ClientUnavailable", "Flow was built without a Client"))
    }
}
