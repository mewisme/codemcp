//! Native workspace module. Phase 1 scope: build info and envelope validation through the shared
//! protocol crate. Workspace core (context, memory, skills, agents) is added by later phases.
// `#[napi]` expands to FFI glue that needs `unsafe`; none of our own code does (denied workspace-wide).
#![allow(missing_docs, unsafe_code)]

use codemcp_protocol::{PROTOCOL_VERSION, ProtocolError, parse_envelope};
use napi::bindgen_prelude::*;
use napi_derive::napi;

/// Build information reported to the extension for version-sync enforcement.
#[napi(object)]
pub struct NativeInfo {
    pub version: String,
    pub protocol_version: u32,
    pub target: String,
}

fn to_napi(e: ProtocolError) -> Error {
    // The reason is a small JSON document so the TypeScript side can rebuild a typed error.
    Error::new(
        Status::InvalidArg,
        serde_json::to_string(&e)
            .unwrap_or_else(|_| "{\"code\":\"Internal\",\"message\":\"error\"}".into()),
    )
}

/// Returns build information.
#[napi]
pub fn native_info() -> NativeInfo {
    NativeInfo {
        version: env!("CARGO_PKG_VERSION").to_owned(),
        protocol_version: PROTOCOL_VERSION,
        target: format!("{}-{}", std::env::consts::OS, std::env::consts::ARCH),
    }
}

/// Validates a bridge frame with the shared Rust parser and returns it re-encoded canonically.
#[napi]
pub fn validate_envelope(raw: String) -> Result<String> {
    let env = parse_envelope(raw.as_bytes()).map_err(to_napi)?;
    env.encode().map_err(to_napi)
}

/// Private per-workspace memory database. One handle per workspace; calls are JSON in, JSON out so the TypeScript side
/// stays a thin adapter and the rules (provenance, secrets, limits, search) live only in Rust.
#[napi]
pub struct MemoryStore {
    inner: std::sync::Mutex<Option<codemcp_memory::Store>>,
}

fn mem_err(e: &codemcp_memory::MemError) -> Error {
    Error::new(
        Status::InvalidArg,
        serde_json::json!({"code": e.code(), "message": e.to_string()}).to_string(),
    )
}

#[napi]
impl MemoryStore {
    /// Closes the database and releases its files (needed on Windows before the files can be removed or updated).
    #[napi]
    pub fn close(&self) {
        if let Ok(mut g) = self.inner.lock() {
            *g = None;
        }
    }

    /// Opens (creating and migrating) the database for `identity`.
    #[napi(constructor)]
    pub fn new(path: String, identity: String) -> Result<Self> {
        let store = codemcp_memory::Store::open(std::path::Path::new(&path), &identity)
            .map_err(|e| mem_err(&e))?;
        Ok(Self {
            inner: std::sync::Mutex::new(Some(store)),
        })
    }

    /// Runs one memory method.
    #[napi]
    pub fn call(&self, method: String, args_json: String, principal: String) -> Result<String> {
        let args: serde_json::Value = serde_json::from_str(&args_json).map_err(|_| {
            mem_err(&codemcp_memory::MemError::Invalid(
                "arguments are not valid JSON".into(),
            ))
        })?;
        let guard = self
            .inner
            .lock()
            .map_err(|_| mem_err(&codemcp_memory::MemError::Storage))?;
        let store = guard
            .as_ref()
            .ok_or_else(|| mem_err(&codemcp_memory::MemError::Storage))?;
        codemcp_memory::dispatch(store, &method, &args, &principal)
            .map(|v| v.to_string())
            .map_err(|e| mem_err(&e))
    }
}

/// Async proof that work runs off the extension host's JavaScript thread.
#[napi]
pub async fn echo_async(value: String) -> Result<String> {
    tokio::time::sleep(std::time::Duration::from_millis(1)).await;
    Ok(value)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn info_matches_protocol_constants() {
        let i = native_info();
        assert_eq!(i.protocol_version, PROTOCOL_VERSION);
        assert!(!i.version.is_empty());
    }
}
