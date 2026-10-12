//! Coalesced target discovery and selected/active inventory projection.
use super::*;

// Share recent inventory reads across shell initialization and tray refresh.
// The selected target is still inspected directly before every attachment.
const DISCOVERY_CACHE_TTL: Duration = Duration::from_secs(15);

#[derive(Default)]
pub(super) struct RuntimeInventory {
    pub(super) catalog: RwLock<HashMap<String, (RuntimeTargetLocator, RuntimeTarget)>>,
    pub(super) discovery: Mutex<Option<(Instant, Result<RuntimeDiscovery, String>)>>,
}

impl RuntimeInventory {
    fn is_cache_fresh(at: Instant) -> bool {
        at.elapsed() < DISCOVERY_CACHE_TTL
    }
}

impl RuntimeTargetManager {
    pub async fn discover_targets(&self) -> Result<RuntimeTargetsSnapshot, String> {
        // Keep the lock across inspection to coalesce concurrent WSL `go run`
        // callers. Cache errors briefly too, rather than immediately starting
        // the same expensive failed command for every waiting consumer.
        let discovery = {
            let mut cached = self.inventory.discovery.lock().await;
            if let Some(result) = cached
                .as_ref()
                .filter(|(at, _)| RuntimeInventory::is_cache_fresh(*at))
                .map(|(_, result)| result.clone())
            {
                result
            } else {
                let result = self.launcher.discover().await.map_err(|e| e.to_string());
                if let Ok(value) = &result {
                    self.update_catalog(value).await;
                }
                *cached = Some((Instant::now(), result.clone()));
                result
            }
        }?;

        let selected = self.preferences.selected();
        let selected_target_id = selected
            .as_ref()
            .and_then(|value| value.target_id.as_deref());
        let active_target_id = self
            .active
            .lock()
            .await
            .as_ref()
            .map(|active| active.target.target_id.clone());
        let mut targets = discovery
            .targets
            .iter()
            .map(|target| {
                RuntimeTargetView::from_target(
                    target,
                    selected_target_id,
                    active_target_id.as_deref(),
                )
            })
            .collect::<Vec<_>>();
        targets.sort_by(|left, right| {
            left.kind
                .cmp(&right.kind)
                .then_with(|| left.distribution.cmp(&right.distribution))
                .then_with(|| left.target_id.cmp(&right.target_id))
        });

        Ok(RuntimeTargetsSnapshot {
            targets,
            issues: discovery.issues,
            selected,
            active_target_id,
            connection: self.connection_state.snapshot(),
            switch_generation: self.switch_generation.load(Ordering::SeqCst),
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn discovery_cache_ttl_bounds_reuse_of_successes_and_failures() {
        assert!(RuntimeInventory::is_cache_fresh(Instant::now()));
        assert!(!RuntimeInventory::is_cache_fresh(
            Instant::now() - DISCOVERY_CACHE_TTL
        ));
        assert!(!RuntimeInventory::is_cache_fresh(
            Instant::now() - DISCOVERY_CACHE_TTL * 2
        ));
    }
}
