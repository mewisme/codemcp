//! Target resolution, catalog refresh and inspection identity fencing.
use super::*;

impl RuntimeTargetManager {
    pub(super) async fn update_catalog(&self, discovery: &RuntimeDiscovery) {
        let mut catalog = self.inventory.catalog.write().await;
        catalog.clear();
        for target in &discovery.targets {
            catalog.insert(target.target_id.clone(), (target.locator(), target.clone()));
        }
    }

    pub(super) async fn refresh_catalog_target(
        &self,
        locator: &RuntimeTargetLocator,
        expected_target_id: &str,
    ) {
        let Ok(target) = self.launcher.inspect(locator).await else {
            return;
        };
        if target.target_id != expected_target_id {
            return;
        }
        self.inventory
            .catalog
            .write()
            .await
            .insert(target.target_id.clone(), (locator.clone(), target));
    }

    pub(super) async fn resolve_target(
        &self,
        target_id: &str,
    ) -> Result<(RuntimeTargetLocator, RuntimeTarget), String> {
        let target_id = target_id.trim();
        if target_id.is_empty() {
            return Err("runtime target identity is required".to_owned());
        }
        if let Some((locator, _)) = self.inventory.catalog.read().await.get(target_id).cloned() {
            let target = self
                .launcher
                .inspect(&locator)
                .await
                .map_err(|error| error.to_string())?;
            validate_inspected_identity(target_id, &target)?;
            return Ok((locator, target));
        }

        let discovery = self
            .launcher
            .discover()
            .await
            .map_err(|error| error.to_string())?;
        self.update_catalog(&discovery).await;
        let discovered = discovery
            .targets
            .into_iter()
            .find(|target| target.target_id == target_id)
            .ok_or_else(|| "runtime target is no longer discoverable".to_owned())?;
        let locator = discovered.locator();
        let inspected = self
            .launcher
            .inspect(&locator)
            .await
            .map_err(|error| error.to_string())?;
        validate_inspected_identity(target_id, &inspected)?;
        Ok((locator, inspected))
    }
}

pub(super) fn validate_inspected_identity(
    expected_target_id: &str,
    inspected: &RuntimeTarget,
) -> Result<(), String> {
    if inspected.target_id != expected_target_id {
        return Err("runtime target identity changed during inspection".to_owned());
    }
    Ok(())
}
