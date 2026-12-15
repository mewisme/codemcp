//! Mandatory run limits.

use std::time::Duration;

/// Which limit tripped.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum BudgetKind {
    /// Model requests (turns).
    Turns,
    /// Tool calls dispatched to the port.
    ToolCalls,
    /// Total tokens (input + output + cache) over all requests.
    Tokens,
    /// Wall-clock time since the run started.
    WallTime,
}

/// Limits of one run. Every limit is mandatory and must be non-zero.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Budget {
    /// Maximum model requests.
    pub max_turns: u32,
    /// Maximum tool calls dispatched to the port.
    pub max_tool_calls: u32,
    /// Maximum total tokens.
    pub max_tokens: u64,
    /// Maximum wall time.
    pub max_wall: Duration,
}

impl Default for Budget {
    fn default() -> Self {
        Self {
            max_turns: 40,
            max_tool_calls: 120,
            max_tokens: 2_000_000,
            max_wall: Duration::from_secs(30 * 60),
        }
    }
}

impl Budget {
    /// Reject a budget with a zero limit.
    pub fn validate(&self) -> Result<(), String> {
        let zero = |bad: bool, what: &str| {
            if bad {
                Err(format!("budget {what} must be greater than zero"))
            } else {
                Ok(())
            }
        };
        zero(self.max_turns == 0, "max_turns")?;
        zero(self.max_tool_calls == 0, "max_tool_calls")?;
        zero(self.max_tokens == 0, "max_tokens")?;
        zero(self.max_wall.is_zero(), "max_wall")
    }
}
