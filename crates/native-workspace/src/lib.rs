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
