//! Connection observer with candidate/active publishing and runtime surface cleanup.
use super::*;

pub(super) struct PublishableConnectionObserver {
    local: ConnectionStateStore,
    global: ConnectionStateStore,
    published: AtomicBool,
    was_connected: AtomicBool,
    phase_started: StdMutex<(ConnectionPhase, Instant)>,
    surface_host: Option<Arc<DesktopSurfaceHost>>,
    runtime_id: Option<String>,
    openai: Option<OpenaiReadModel>,
}

impl PublishableConnectionObserver {
    #[cfg(test)]
    pub(super) fn new(global: ConnectionStateStore) -> Arc<Self> {
        Arc::new(Self {
            local: ConnectionStateStore::default(),
            global,
            published: AtomicBool::new(false),
            was_connected: AtomicBool::new(false),
            phase_started: StdMutex::new((ConnectionPhase::Disconnected, Instant::now())),
            surface_host: None,
            runtime_id: None,
            openai: None,
        })
    }

    pub(super) fn for_runtime(
        global: ConnectionStateStore,
        surface_host: Arc<DesktopSurfaceHost>,
        runtime_id: String,
        openai: OpenaiReadModel,
    ) -> Arc<Self> {
        Arc::new(Self {
            local: ConnectionStateStore::default(),
            global,
            published: AtomicBool::new(false),
            was_connected: AtomicBool::new(false),
            phase_started: StdMutex::new((ConnectionPhase::Disconnected, Instant::now())),
            surface_host: Some(surface_host),
            runtime_id: Some(runtime_id),
            openai: Some(openai),
        })
    }

    pub(super) fn snapshot(&self) -> ConnectionSnapshot {
        self.local.snapshot()
    }

    pub(super) fn phase_elapsed(&self) -> Duration {
        self.phase_started
            .lock()
            .map(|phase| phase.1.elapsed())
            .unwrap_or_default()
    }

    pub(super) fn activate(&self) {
        self.published.store(true, Ordering::SeqCst);
        self.global.replace(self.local.snapshot());
    }

    pub(super) fn deactivate(&self) {
        self.published.store(false, Ordering::SeqCst);
    }
}

impl ConnectionObserver for PublishableConnectionObserver {
    fn update(&self, snapshot: ConnectionSnapshot) {
        if let Ok(mut phase) = self.phase_started.lock() {
            if phase.0 != snapshot.phase {
                *phase = (snapshot.phase, Instant::now());
            }
        }
        let connected = snapshot.phase == ConnectionPhase::Connected;
        let was_connected = self.was_connected.swap(connected, Ordering::SeqCst);
        if was_connected && !connected {
            if let Some(openai) = &self.openai {
                openai.reset();
            }
            if let (Some(host), Some(runtime_id)) = (&self.surface_host, &self.runtime_id) {
                host.release_runtime(runtime_id);
            }
        }
        self.local.replace(snapshot.clone());
        if self.published.load(Ordering::SeqCst) {
            self.global.replace(snapshot);
        }
    }
}
