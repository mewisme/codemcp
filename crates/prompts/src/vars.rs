//! The variables a templated guide may read. Every one is a fact the workspace host attests about itself, never client
//! input and never a permission: what a credential may call is decided by the gateway and shown by `tools/list`.

/// Names a `template: true` guide may print or test.
pub const GUIDE_VARIABLES: &[&str] = &[
    "trusted",
    "location",
    "nativeLoaded",
    "artifacts",
    "pythonReady",
    "python",
    "bunReady",
    "bun",
    "features",
    "problems",
];
