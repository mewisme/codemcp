use napi_derive::napi;

#[napi]
pub fn native_version() -> String {
    env!("CARGO_PKG_VERSION").to_string()
}

/// Async call that runs on the napi tokio runtime, off the extension host's JS thread.
#[napi]
pub async fn async_add(a: i64, b: i64) -> napi::Result<i64> {
    tokio::time::sleep(std::time::Duration::from_millis(5)).await;
    a.checked_add(b).ok_or_else(|| napi::Error::from_reason("overflow"))
}

/// Proves the workspace-side Rust core can use SQLite + files (bundled, no system dependency).
#[napi]
pub fn sqlite_probe(path: String) -> napi::Result<String> {
    let mut c = lease::Coordinator::open(std::path::Path::new(&path))
        .map_err(|e| napi::Error::from_reason(format!("open: {e}")))?;
    let g = c
        .activate("napi", "probe")
        .map_err(|e| napi::Error::from_reason(e.to_string()))?
        .map_err(|_| napi::Error::from_reason("held"))?;
    Ok(format!("generation={g}"))
}
