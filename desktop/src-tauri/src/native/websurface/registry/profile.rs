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
        let _ = self.surface_label(runtime_id, &request.surface_id)?;
        (self.persist_profile_ready)(request.authenticated).map_err(|_| {
            callback_error(
                ErrorCode::Internal,
                "persist Desktop profile readiness failed",
                false,
            )
        })?;
        self.profile_ready
            .store(request.authenticated, Ordering::SeqCst);
        Ok(ProfileLoginVerifyResponse { accepted: true })
    }

    pub(in super::super) fn logout_profile(
        &self,
        request: ProfileLogoutRequest,
    ) -> Result<ProfileLogoutResponse, ProtocolError> {
        self.validate_profile_id(&request.profile_id)?;
        self.release_for_logout();
        let cleanup_label = profile_cleanup_label(&self.profile_id)?;
        self.adapter
            .create(&cleanup_label, false)
            .map_err(|error| {
                native_callback_error("create Desktop profile cleanup surface", error, false)
            })?;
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
        self.profile_ready.store(false, Ordering::SeqCst);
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
        (self.persist_profile_ready)(false).map_err(|_| {
            callback_error(
                ErrorCode::Internal,
                "persist Desktop profile readiness failed",
                false,
            )
        })?;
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
