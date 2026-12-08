//! Cloudflare integration: origin-side verification of Cloudflare Access JWTs and the lifecycle of a managed
//! `cloudflared` child process. Neither contains MCP logic: the gateway routes both through its single dispatcher.

mod access;
mod jobguard;
mod process;

pub use access::{
    AccessConfig, AccessError, AccessVerifier, HttpJwks, Identity, Jwk, JwksSource,
    validate_team_domain,
};
pub use jobguard::adopt as adopt_into_kill_on_close_job;
pub use process::{
    Cloudflared, CloudflaredConfig, Mode, ProcessError, ProcessState, ProcessStatus, verify_binary,
};
