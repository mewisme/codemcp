//! Bounded native DevTools evaluation encoding and response decoding.
#[cfg(any(test, target_os = "windows"))]
use super::*;

#[cfg(any(test, target_os = "windows"))]
pub(super) fn devtools_evaluation_parameters(script: &str) -> SurfaceResult<String> {
    Ok(serde_json::to_string(&json!({
        "expression": script,
        "awaitPromise": true,
        "returnByValue": true,
    }))?)
}

#[cfg(any(test, target_os = "windows"))]
pub(super) fn parse_devtools_evaluation(response: &str) -> SurfaceResult<String> {
    let payload: Value = serde_json::from_str(response)?;
    if payload.get("exceptionDetails").is_some() {
        return Err(io::Error::other("native WebView JavaScript evaluation failed").into());
    }
    let value = payload
        .get("result")
        .and_then(|result| result.get("value"))
        .ok_or_else(|| io::Error::other("native WebView JavaScript returned no value"))?;
    Ok(serde_json::to_string(value)?)
}
