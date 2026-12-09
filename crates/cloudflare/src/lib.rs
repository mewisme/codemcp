//! Cloudflare integration: verification of Cloudflare Access assertions (`Cf-Access-Jwt-Assertion`). It contains no
//! MCP logic and no tunnel transport (that is `codemcp-cf-tunnel`). The small job guard is a child-process helper
//! used by the browser crate, not by any Cloudflare code.

mod access;
mod jobguard;

pub use access::{
    AccessConfig, AccessError, AccessVerifier, HttpJwks, Identity, Jwk, JwksSource,
    validate_team_domain,
};
pub use jobguard::adopt as adopt_into_kill_on_close_job;
