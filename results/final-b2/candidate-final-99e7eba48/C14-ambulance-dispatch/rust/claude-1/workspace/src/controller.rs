//! Minimal controller: starts the process (Worker + Client), triggers every user action, and
//! reads its state. Everything goes through the Dex Client; nothing writes Flow state directly.

use std::path::PathBuf;
use std::sync::Arc;
use std::thread::{self, JoinHandle};
use std::time::Duration;

use dex_sdk::{
    BlobCache, BlobCacheConfig, Client, ClientOptions, FlowStatus, PullWorkerOptions, Registry,
    SdkError, SdkResult, StartFlowOptions, Worker, WorkerOptions,
};

use crate::dispatch_flow::*;
use crate::domain::*;
use crate::services::Services;

pub const DEFAULT_SERVER_ADDRESS: &str = "127.0.0.1:8801";

#[derive(Debug)]
pub enum ControllerError {
    /// The incident number or address is empty.
    InvalidIncident(&'static str),
    /// Another incident report already owns this incident number.
    IncidentNumberTaken(String),
    /// The incident is unknown, or it has already finished.
    NoActiveIncident(String),
    /// The incident is not at a point where this action applies.
    NotApplicable(String),
    Dex(SdkError),
    Startup(String),
}

impl std::fmt::Display for ControllerError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{self:?}")
    }
}
impl std::error::Error for ControllerError {}

pub struct Controller {
    client: Arc<Client>,
    worker: Option<Arc<Worker>>,
    worker_thread: Option<JoinHandle<SdkResult<()>>>,
    cache: Arc<BlobCache>,
    _cache_directory: tempfile::TempDir,
}

fn flow_id(incident_number: &str) -> String {
    format!("incident-{incident_number}")
}

impl Controller {
    /// Starts the process: a Worker that runs the Flow and a Client for the user actions.
    pub fn start(server_address: &str, services: Services) -> Result<Self, ControllerError> {
        Self::connect(server_address, Some(services))
    }

    /// Client only, for a process that talks to Workers running elsewhere.
    pub fn connect_client_only(server_address: &str) -> Result<Self, ControllerError> {
        Self::connect(server_address, None)
    }

    fn connect(server_address: &str, worker_services: Option<Services>) -> Result<Self, ControllerError> {
        let startup = |e: &dyn std::fmt::Display| ControllerError::Startup(e.to_string());
        let directory = tempfile::tempdir().map_err(|e| startup(&e))?;
        let cache_path: PathBuf = directory.path().to_path_buf();
        let cache = Arc::new(
            BlobCache::open(BlobCacheConfig::new(cache_path, 64 * 1024 * 1024, 10_000).map_err(|e| startup(&e))?)
                .map_err(|e| startup(&e))?,
        );
        let registry_services = worker_services.clone().unwrap_or_else(Services::fixed);
        let registry = Registry::new()
            .register(EmergencyDispatchFlow::new(registry_services))
            .map_err(|e| startup(&e))?;
        let client = Arc::new(
            Client::try_new(registry.clone(), Arc::clone(&cache), ClientOptions::new().server_address(server_address))
                .map_err(|e| startup(&e))?,
        );
        let (mut worker, mut worker_thread) = (None, None);
        if worker_services.is_some() {
            let w = Arc::new(
                Worker::try_new(
                    registry,
                    Arc::clone(&cache),
                    WorkerOptions::new()
                        .server_address(server_address)
                        .pull(PullWorkerOptions::new().max_concurrent_tasks(32)),
                )
                .map_err(|e| startup(&e))?,
            );
            let running = Arc::clone(&w);
            worker_thread = Some(thread::spawn(move || running.start()));
            let registered = tokio::runtime::Builder::new_current_thread()
                .enable_all()
                .build()
                .map_err(|e| startup(&e))?
                .block_on(async { tokio::time::timeout(Duration::from_secs(30), w.wait_pull_registered()).await });
            let ready = match registered {
                Ok(Ok(())) => Ok(()),
                Ok(Err(e)) => Err(e.to_string()),
                Err(e) => Err(e.to_string()),
            };
            if let Err(message) = ready {
                w.stop();
                if let Some(t) = worker_thread.take() {
                    let _ = t.join();
                }
                return Err(ControllerError::Startup(message));
            }
            worker = Some(w);
        }
        Ok(Self { client, worker, worker_thread, cache, _cache_directory: directory })
    }

    // ---- User actions ----------------------------------------------------------------------

    /// Action: report an incident. Starts the dispatch process for it. Repeating the same
    /// report is harmless; a different address under the same number is refused.
    pub fn report_incident(&self, number: &str, address: &str) -> Result<String, ControllerError> {
        let (number, address) = (number.trim(), address.trim());
        if number.is_empty() {
            return Err(ControllerError::InvalidIncident("incident number is empty"));
        }
        if address.is_empty() {
            return Err(ControllerError::InvalidIncident("address is empty"));
        }
        let id = flow_id(number);
        let options = StartFlowOptions::new()
            .request_id(format!("report-incident:{number}:{address}"))
            .ignore_already_started(true);
        let flow = EmergencyDispatchFlow::new(Services::fixed());
        let incident = Incident { number: number.to_string(), address: address.to_string() };
        match self.client.start_flow_with_options(&flow, &id, incident, options) {
            Ok(_) => Ok(id),
            Err(SdkError::FlowAlreadyStarted { .. }) => Err(ControllerError::IncidentNumberTaken(number.to_string())),
            Err(e) => Err(ControllerError::Dex(e)),
        }
    }

    /// Action: dispatching failed repeatedly and a dispatcher asks for another try. The same
    /// references go out again, so no crew is dispatched twice.
    pub fn retry_dispatch(&self, number: &str) -> Result<(), ControllerError> {
        match self.client.invoke_rpc_without_input(&flow_id(number), RETRY_DISPATCH) {
            Ok(()) => Ok(()),
            Err(SdkError::FlowNotActiveOrNotFound { .. } | SdkError::FlowNotFound { .. }) => {
                Err(ControllerError::NoActiveIncident(number.to_string()))
            }
            Err(SdkError::WorkerInvocation { .. }) => Err(ControllerError::NotApplicable(
                "no dispatch is waiting for a retry".to_string(),
            )),
            Err(e) => Err(ControllerError::Dex(e)),
        }
    }

    // ---- State -----------------------------------------------------------------------------

    /// Reads the committed state: location used, the provider that found it, crews dispatched.
    pub fn incident_state(&self, number: &str) -> Result<IncidentState, ControllerError> {
        let read = self.client.get_attributes(
            &flow_id(number),
            (&INCIDENT, &STATUS, &LOCATION, &LOCATION_PROVIDER, &DISPATCHED_CREWS, &UNWITHDRAWN_STATIONS),
        );
        match read {
            Ok((incident, status, location, location_provider, crews, unwithdrawn)) => Ok(IncidentState {
                incident,
                status,
                location,
                location_provider,
                dispatched_crews: crews.unwrap_or_default(),
                unwithdrawn_stations: unwithdrawn.unwrap_or_default(),
            }),
            Err(SdkError::FlowNotFound { .. }) => Err(ControllerError::NoActiveIncident(number.to_string())),
            Err(e) => Err(ControllerError::Dex(e)),
        }
    }

    /// Waits until the incident's process has ended, then returns its state.
    pub fn wait_until_finished(&self, number: &str, limit: Duration) -> Result<(FlowStatus, IncidentState), ControllerError> {
        let result = self
            .client
            .wait_for_flow_with_timeout(&flow_id(number), limit)
            .map_err(ControllerError::Dex)?;
        Ok((result.status(), self.incident_state(number)?))
    }

    /// Waits until the status reaches `wanted`, polling the committed state.
    pub fn wait_for_status(&self, number: &str, wanted: IncidentStatus, limit: Duration) -> Result<IncidentState, ControllerError> {
        let mut waited = Duration::ZERO;
        loop {
            let state = self.incident_state(number)?;
            if state.status == Some(wanted) {
                return Ok(state);
            }
            if waited >= limit {
                return Err(ControllerError::NotApplicable(format!("status stayed {:?}", state.status)));
            }
            thread::sleep(Duration::from_millis(200));
            waited += Duration::from_millis(200);
        }
    }

    pub fn shutdown(mut self) {
        if let Some(worker) = self.worker.take() {
            worker.stop();
        }
        if let Some(t) = self.worker_thread.take() {
            if let Ok(Err(e)) = t.join() {
                tracing::error!(error = %e, "Worker stopped with an error");
            }
        }
        let _ = self.cache.close();
    }
}
