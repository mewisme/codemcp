//! Cloudflare integration: verification of Cloudflare Access assertions (`Cf-Access-Jwt-Assertion`). It contains no
//! MCP logic and no tunnel transport (that is `codemcp-cf-tunnel`).

mod access;

pub use access::{
    AccessConfig, AccessError, AccessVerifier, HttpJwks, Identity, Jwk, JwksSource,
    validate_team_domain,
};
