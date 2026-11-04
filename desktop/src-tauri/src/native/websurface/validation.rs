//! Runtime-scoped identity checks, owner metadata validation,
//! bounds limits and native protocol error sanitization.
use super::*;

pub(super) fn validate_surface_owner(request: &SurfaceCreateRequest) -> Result<(), ProtocolError> {
    match request.owner.as_str() {
        "launcher_primary" if request.agent_id.is_empty() && request.workspace_id.is_empty() => {
            Ok(())
        }
        "managed_agent" if !request.agent_id.is_empty() && !request.workspace_id.is_empty() => {
            Ok(())
        }
        "debug_session" if request.agent_id.is_empty() && !request.workspace_id.is_empty() => {
            Ok(())
        }
        "launcher_primary" | "managed_agent" | "debug_session" => Err(callback_error(
            ErrorCode::InvalidArgument,
            "Desktop WebSurface owner metadata is inconsistent",
            false,
        )),
        _ => Err(callback_error(
            ErrorCode::InvalidArgument,
            "Desktop WebSurface owner is invalid",
            false,
        )),
    }
}

pub(super) fn validate_surface_id(surface_id: &str) -> Result<(), ProtocolError> {
    validate_id("surface_id", surface_id, "surface", 8)
        .map_err(|error| callback_error(ErrorCode::InvalidArgument, &error.to_string(), false))
}

pub(super) fn validate_bounds(bounds: SurfaceBounds) -> Result<(), ProtocolError> {
    if !bounds.x.is_finite()
        || !bounds.y.is_finite()
        || !bounds.width.is_finite()
        || !bounds.height.is_finite()
        || bounds.x < 0.0
        || bounds.y < 0.0
        || bounds.x > MAX_SURFACE_COORDINATE
        || bounds.y > MAX_SURFACE_COORDINATE
        || bounds.width <= 0.0
        || bounds.height <= 0.0
        || bounds.width > MAX_SURFACE_DIMENSION
        || bounds.height > MAX_SURFACE_DIMENSION
    {
        return Err(callback_error(
            ErrorCode::InvalidArgument,
            "Desktop WebSurface bounds are invalid",
            false,
        ));
    }
    Ok(())
}

pub(super) fn surface_label(runtime_id: &str, surface_id: &str) -> Result<String, ProtocolError> {
    validate_id("runtime_id", runtime_id, "inst", 16)
        .map_err(|error| callback_error(ErrorCode::InvalidArgument, &error.to_string(), false))?;
    validate_surface_id(surface_id)?;
    let runtime = runtime_id.trim_start_matches("inst_");
    let surface = surface_id.trim_start_matches("surface_");
    Ok(format!("surface-{runtime}-{surface}"))
}

pub(super) fn profile_cleanup_label(profile_id: &str) -> Result<String, ProtocolError> {
    validate_id("profile_id", profile_id, "profile", 8)
        .map_err(|error| callback_error(ErrorCode::InvalidArgument, &error.to_string(), false))?;
    Ok(format!(
        "profile-cleanup-{}",
        profile_id.trim_start_matches("profile_")
    ))
}

pub(super) fn surface_navigation_allowed(url: &Url) -> bool {
    url.scheme() == "https" || url.as_str() == "about:blank"
}

// Remember only the ChatGPT pathname: never persist OAuth parameters, query
// strings, credentials, or a navigation outside the primary origin.
pub(super) fn safe_primary_url(value: &str) -> Option<String> {
    if value.len() > MAX_SURFACE_URL_BYTES {
        return None;
    }
    let url = Url::parse(value).ok()?;
    if url.scheme() != "https"
        || url.host_str() != Some("chatgpt.com")
        || !url.username().is_empty()
        || url.password().is_some()
        || url.port().is_some()
        || url.path().starts_with("/auth/")
        || url.path().starts_with("/api/")
        || (url.path() == "/"
            && url
                .query_pairs()
                .any(|(key, value)| key == "temporary-chat" && value == "true"))
    {
        return None;
    }
    Some(format!("https://chatgpt.com{}", url.path()))
}

pub(super) fn callback_error(code: ErrorCode, message: &str, retryable: bool) -> ProtocolError {
    ProtocolError {
        code,
        message: message.to_owned(),
        retryable,
        stale: false,
    }
}

pub(super) fn native_callback_error(
    action: &str,
    _error: Box<dyn Error>,
    retryable: bool,
) -> ProtocolError {
    callback_error(
        ErrorCode::Unavailable,
        &format!("{action} failed in the native host"),
        retryable,
    )
}
