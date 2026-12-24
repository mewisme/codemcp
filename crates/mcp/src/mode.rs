//! The two public MCP operating modes. A mode decides which tools a client sees and may name in `tools/call`; it is a
//! presentation choice and never changes what a caller is allowed to do.

use serde::{Deserialize, Serialize};
use std::sync::atomic::{AtomicBool, Ordering};

/// How the tool catalogue is presented to MCP clients.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum McpMode {
    /// Only `search`, `execute` and the few tools the server keeps public are listed; native tools are reached through `execute`.
    #[default]
    Code,
    /// Every native tool is public.
    Direct,
}

impl McpMode {
    /// Wire name.
    pub fn as_str(self) -> &'static str {
        match self {
            McpMode::Code => "code",
            McpMode::Direct => "direct",
        }
    }

    /// Parses a wire name; anything else is refused.
    pub fn parse(s: &str) -> Option<Self> {
        match s {
            "code" => Some(McpMode::Code),
            "direct" => Some(McpMode::Direct),
            _ => None,
        }
    }
}

/// The one effective mode of a server.
#[derive(Debug)]
pub(crate) struct ModeCell(AtomicBool);

impl ModeCell {
    pub(crate) fn new(mode: McpMode) -> Self {
        Self(AtomicBool::new(mode == McpMode::Direct))
    }

    pub(crate) fn get(&self) -> McpMode {
        if self.0.load(Ordering::SeqCst) {
            McpMode::Direct
        } else {
            McpMode::Code
        }
    }

    pub(crate) fn set(&self, mode: McpMode) {
        self.0.store(mode == McpMode::Direct, Ordering::SeqCst);
    }
}
