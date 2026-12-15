//! Token estimation and deterministic elision of old tool results.
//!
//! The estimate is a heuristic: UTF-8 bytes divided by 4, rounded up, over the system prompt,
//! the tool specs and every block of the conversation (images count a flat
//! [`IMAGE_TOKENS`]). It deliberately over-counts non-ASCII text.

use codemcp_llm_api::{ContentBlock, Message, ToolSpec};

/// Replacement body of an elided tool result.
pub const ELIDED_PLACEHOLDER: &str = "[output elided to save context]";
/// Flat token estimate of one image.
pub const IMAGE_TOKENS: u64 = 1_000;
/// Elision starts above this share of the window (percent).
pub const HIGH_WATER_PERCENT: u64 = 85;
/// Elision stops once the estimate is at or below this share (percent).
pub const LOW_WATER_PERCENT: u64 = 70;

fn tokens(bytes: usize) -> u64 {
    (bytes as u64).div_ceil(4)
}

fn block_tokens(b: &ContentBlock) -> u64 {
    match b {
        ContentBlock::Text { text } => tokens(text.len()),
        ContentBlock::Image { .. } => IMAGE_TOKENS,
        ContentBlock::ToolUse {
            id, name, input, ..
        } => tokens(id.len() + name.len() + input.to_string().len()),
        ContentBlock::ToolResult {
            tool_use_id,
            content,
            ..
        } => tokens(tool_use_id.len()) + content.iter().map(block_tokens).sum::<u64>(),
        ContentBlock::Thinking {
            text, signature, ..
        } => tokens(text.len() + signature.as_ref().map_or(0, String::len)),
        ContentBlock::Opaque { json, .. } => tokens(json.to_string().len()),
    }
}

/// Estimated tokens of the fixed part of a request (system prompt and tool specs).
pub fn estimate_fixed(system: &str, tools: &[ToolSpec]) -> u64 {
    tokens(system.len())
        + tools
            .iter()
            .map(|t| tokens(t.name.len() + t.description.len() + t.input_schema.to_string().len()))
            .sum::<u64>()
}

/// Estimated tokens of a conversation.
pub fn estimate_messages(messages: &[Message]) -> u64 {
    messages
        .iter()
        .flat_map(|m| m.content.iter())
        .map(block_tokens)
        .sum()
}

fn is_elided(content: &[ContentBlock]) -> bool {
    matches!(content, [ContentBlock::Text { text }] if text == ELIDED_PLACEHOLDER)
}

/// Elide the oldest tool result bodies until the estimate is at or below `low`, or everything
/// eligible is elided. The first message (the task) and the latest turn (the last two
/// messages) are never touched; `tool_use` / `tool_result` pairing is preserved because only
/// the result content is replaced. Returns `(elided_count, new_estimate)`.
pub fn elide_oldest(messages: &mut [Message], mut estimate: u64, low: u64) -> (usize, u64) {
    let protected_from = messages.len().saturating_sub(2);
    let mut count = 0;
    for msg in messages.iter_mut().take(protected_from).skip(1) {
        for block in &mut msg.content {
            if estimate <= low {
                return (count, estimate);
            }
            if let ContentBlock::ToolResult { content, .. } = block {
                if is_elided(content) {
                    continue;
                }
                let before: u64 = content.iter().map(block_tokens).sum();
                *content = vec![ContentBlock::text(ELIDED_PLACEHOLDER)];
                let after = tokens(ELIDED_PLACEHOLDER.len());
                estimate = estimate.saturating_sub(before.saturating_sub(after));
                count += 1;
            }
        }
    }
    (count, estimate)
}
