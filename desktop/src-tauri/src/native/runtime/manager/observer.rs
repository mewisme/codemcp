//! Connection observer with candidate/active publishing and runtime surface cleanup.
use super::*;

// Publishing a snapshot must be serialized with deactivation and successor
// activation; a bare AtomicBool cannot fence an update already past its check.
static OBSERVER_PUBLICATION: StdMutex<()> = StdMutex::new(());

pub(super) struct PublishableConnectionObserver {
    local: ConnectionStateStore,
    global: ConnectionStateStore,
    published: AtomicBool,
    was_connected: AtomicBool,
    phase_started: StdMutex<(ConnectionPhase, Instant)>,
    callback_lease: Option<Arc<crate::native::websurface::RuntimeCallbackLease>>,
    openai: Option<OpenaiReadModel>,
    #[cfg(test)]
    pub(super) before_publish: StdMutex<Option<(Arc<std::sync::Barrier>, Arc<std::sync::Barrier>)>>,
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
            callback_lease: None,
            openai: None,
            #[cfg(test)]
            before_publish: StdMutex::new(None),
        })
    }

    pub(super) fn for_runtime(
        global: ConnectionStateStore,
        callback_lease: Arc<crate::native::websurface::RuntimeCallbackLease>,
        openai: OpenaiReadModel,
    ) -> Arc<Self> {
        Arc::new(Self {
            local: ConnectionStateStore::default(),
            global,
            published: AtomicBool::new(false),
            was_connected: AtomicBool::new(false),
            phase_started: StdMutex::new((ConnectionPhase::Disconnected, Instant::now())),
            callback_lease: Some(callback_lease),
            openai: Some(openai),
            #[cfg(test)]
            before_publish: StdMutex::new(None),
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
        let _publication = OBSERVER_PUBLICATION
            .lock()
            .unwrap_or_else(|err| err.into_inner());
        if let Some(lease) = &self.callback_lease {
            lease.activate();
        }
        self.published.store(true, Ordering::SeqCst);
        self.global.replace(self.local.snapshot());
    }

    pub(super) fn deactivate(&self) {
        let _publication = OBSERVER_PUBLICATION
            .lock()
            .unwrap_or_else(|err| err.into_inner());
        if let Some(lease) = &self.callback_lease {
            lease.deactivate();
        }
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
            // A transport reconnect does not establish runtime incarnation
            // loss. The target manager retires native surfaces only after
            // validating and publishing a replacement runtime incarnation.
        }
        self.local.replace(snapshot.clone());
        #[cfg(test)]
        {
            if let Some((arrived, resume)) = self
                .before_publish
                .lock()
                .unwrap_or_else(|err| err.into_inner())
                .clone()
            {
                arrived.wait();
                resume.wait();
            }
        }
        let _publication = OBSERVER_PUBLICATION
            .lock()
            .unwrap_or_else(|err| err.into_inner());
        if self.published.load(Ordering::SeqCst) {
            self.global.replace(snapshot);
        }
    }
}
