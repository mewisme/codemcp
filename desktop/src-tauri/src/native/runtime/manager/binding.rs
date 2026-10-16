//! Runtime incarnation matching and fail-closed operation / target fencing.
use super::*;

pub(super) fn same_runtime_incarnation(current: &RuntimeTarget, inspected: &RuntimeTarget) -> bool {
    current.target_id == inspected.target_id
        && current.runtime_id == inspected.runtime_id
        && current.run_id == inspected.run_id
}

pub(super) fn matches_active_target(
    current: &RuntimeTarget,
    connection: &ConnectionSnapshot,
    inspected: &RuntimeTarget,
) -> bool {
    connection.phase == ConnectionPhase::Connected
        && same_runtime_incarnation(current, inspected)
        && connection.target_id.as_deref() == Some(inspected.target_id.as_str())
        && connection.runtime_id.as_deref() == Some(inspected.runtime_id.as_str())
        && connection.run_id.as_deref() == Some(inspected.run_id.as_str())
}

// Fences a UI action to the target that rendered it. Without this check, an
// action queued just before switching targets could mutate the new runtime.
pub(super) fn validate_expected_target_id(
    expected_target_id: Option<&str>,
    active_target_id: &str,
) -> Result<(), String> {
    if expected_target_id.is_some_and(|expected| expected != active_target_id) {
        return Err("Desktop runtime target changed; refresh the view".to_owned());
    }
    Ok(())
}

pub(super) fn validate_operator_binding(
    expected_target_id: Option<&str>,
    expected_generation: Option<u64>,
    expected_run_id: Option<&str>,
    active_target_id: &str,
    active_generation: u64,
    active_run_id: Option<&str>,
) -> Result<(), String> {
    // Operator reads/mutations must be anchored to the view that initiated
    // them. Optional wire fields remain for older callers, but omitting them
    // must not turn a stale UI action into an unscoped operation.
    if expected_target_id.is_none_or(str::is_empty)
        || expected_generation.is_none()
        || expected_run_id.is_none_or(str::is_empty)
        || active_run_id.is_none_or(str::is_empty)
    {
        return Err("Desktop runtime session binding is required; refresh the view".to_owned());
    }
    validate_expected_target_id(expected_target_id, active_target_id)?;
    if expected_generation.is_some_and(|generation| generation != active_generation)
        || expected_run_id.is_some_and(|run| Some(run) != active_run_id)
    {
        return Err("Desktop runtime session changed; refresh the view".to_owned());
    }
    Ok(())
}

pub(super) fn validate_operation_name(operation: &str) -> Result<(), String> {
    if operation != operation.trim()
        || operation.is_empty()
        || operation.len() > 128
        || operation.starts_with("desktop.")
        || !operation.bytes().all(|byte| {
            byte.is_ascii_lowercase() || byte.is_ascii_digit() || matches!(byte, b'.' | b'_' | b'-')
        })
    {
        return Err("canonical runtime operation is invalid".to_owned());
    }
    Ok(())
}

pub(super) fn validate_native_lifecycle_binding(
    expected_target_id: &str,
    expected_generation: u64,
    expected_state: RuntimeTargetState,
    expected_run_id: Option<&str>,
    actual: &RuntimeTarget,
    active_generation: u64,
    confirmed: bool,
) -> Result<(), String> {
    if !confirmed {
        return Err("native runtime lifecycle confirmation is required".to_owned());
    }
    if expected_target_id.is_empty()
        || expected_target_id != actual.target_id
        || expected_generation != active_generation
        || expected_state != actual.state
    {
        return Err("native runtime target or state changed; refresh before continuing".to_owned());
    }
    if actual.running {
        if actual.run_id.is_empty() || expected_run_id != Some(actual.run_id.as_str()) {
            return Err("native runtime run changed; refresh before continuing".to_owned());
        }
    } else if expected_run_id.is_some_and(|run| !run.is_empty()) {
        return Err("native runtime was stopped after the last observed run".to_owned());
    }
    if !actual.binary_installed {
        return Err(
            "verified CodeMCP executable is required before lifecycle management".to_owned(),
        );
    }
    if actual.ownership_conflict {
        return Err("runtime target ownership conflict blocks lifecycle changes".to_owned());
    }
    Ok(())
}
