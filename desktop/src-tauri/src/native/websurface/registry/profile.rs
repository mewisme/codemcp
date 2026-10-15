//! Login readiness and profile logout service on the sole WebSurface host.
use super::*;

impl DesktopSurfaceHost {
    pub(in super::super) fn prepare_login(
        &self,
        runtime_id: &str,
        request: ProfileLoginPrepareRequest,
    ) -> Result<ProfileLoginPrepareResponse, ProtocolError> {
        self.validate_profile_id(&request.profile_id)?;
        self.with_ready_surface(runtime_id, &request.surface_id, |record| {
            self.adapter
                .set_visible(&record.label, true)
                .and_then(|_| self.adapter.focus(&record.label))
                .map_err(|error| {
                    native_callback_error("prepare Desktop profile login", error, true)
                })
        })?;
        Ok(ProfileLoginPrepareResponse { prepared: true })
    }

    pub(in super::super) fn verify_login(
        &self,
        runtime_id: &str,
        request: ProfileLoginVerifyRequest,
    ) -> Result<ProfileLoginVerifyResponse, ProtocolError> {
        self.validate_profile_id(&request.profile_id)?;
        self.with_ready_surface(runtime_id, &request.surface_id, |_| {
            (self.persist_profile_ready)(request.authenticated).map_err(|_| {
                callback_error(
                    ErrorCode::Internal,
                    "persist Desktop profile readiness failed",
                    false,
                )
            })?;
            self.profile_ready
                .store(request.authenticated, Ordering::SeqCst);
            Ok(())
        })?;
        Ok(ProfileLoginVerifyResponse { accepted: true })
    }

    pub(in super::super) fn logout_profile(
        &self,
        request: ProfileLogoutRequest,
    ) -> Result<ProfileLogoutResponse, ProtocolError> {
        self.validate_profile_id(&request.profile_id)?;
        let _cleanup = self.profile_cleanup.try_lock().map_err(|_| {
            callback_error(
                ErrorCode::Unavailable,
                "Desktop profile cleanup is already running",
                true,
            )
        })?;
        if self.closed.load(Ordering::SeqCst) {
            return Err(callback_error(
                ErrorCode::Unavailable,
                "Desktop WebSurface host is closed",
                false,
            ));
        }
        self.logout_in_progress.store(true, Ordering::SeqCst);
        let _logout = LogoutInProgress(&self.logout_in_progress);
        // Persist not-ready BEFORE touching native WebView2 data: a crash or
        // native clear failure must not leave a stale authenticated-ready
        // state on disk. An in-memory quarantine remains until cleanup passes.
        self.profile_cleanup_required.store(true, Ordering::SeqCst);
        (self.persist_profile_ready)(false).map_err(|_| {
            callback_error(
                ErrorCode::Internal,
                "persist Desktop profile readiness failed",
                false,
            )
        })?;
        self.profile_ready.store(false, Ordering::SeqCst);
        self.release_for_logout()?;
        let cleanup_label = profile_cleanup_label(&self.profile_id)?;
        if self.adapter.is_attached(&cleanup_label) {
            self.adapter.close(&cleanup_label).map_err(|error| {
                native_callback_error(
                    "remove previous Desktop profile cleanup surface",
                    error,
                    true,
                )
            })?;
        }
        if let Err(error) = self.adapter.create(&cleanup_label, false) {
            // The native factory can fail after allocating its controller.
            // Leave the profile quarantined if best-effort cleanup fails.
            let _ = self.adapter.close(&cleanup_label);
            return Err(native_callback_error(
                "create Desktop profile cleanup surface",
                error,
                false,
            ));
        }
        let clear_result = self.adapter.clear_all_browsing_data(&cleanup_label);
        let close_result = self.adapter.close(&cleanup_label);
        if let Err(error) = clear_result {
            return Err(native_callback_error(
                "clear Desktop OpenAI profile",
                error,
                false,
            ));
        }
        if let Err(error) = close_result {
            return Err(native_callback_error(
                "close Desktop profile cleanup surface",
                error,
                false,
            ));
        }
        // Logout must clear even a legacy/invalid stored URL that was ignored
        // during initialization. Serialize with in-flight URL snapshots.
        let mut primary_last_url = self.primary_last_url.lock().map_err(|_| {
            callback_error(
                ErrorCode::Internal,
                "Desktop primary URL state is unavailable",
                false,
            )
        })?;
        (self.persist_primary_last_url)(None).map_err(|_| {
            callback_error(
                ErrorCode::Internal,
                "clear Desktop primary URL failed",
                false,
            )
        })?;
        *primary_last_url = None;
        self.profile_cleanup_required.store(false, Ordering::SeqCst);
        Ok(ProfileLogoutResponse { cleared: true })
    }

    fn validate_profile_id(&self, profile_id: &str) -> Result<(), ProtocolError> {
        validate_id("profile_id", profile_id, "profile", 8).map_err(|error| {
            callback_error(ErrorCode::InvalidArgument, &error.to_string(), false)
        })?;
        if profile_id != self.profile_id {
            return Err(callback_error(
                ErrorCode::Conflict,
                "Desktop profile identity does not match this launcher",
                false,
            ));
        }
        Ok(())
    }
}
