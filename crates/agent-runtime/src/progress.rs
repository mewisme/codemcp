//! Coalesces streamed text into short, rate-limited progress lines.

use std::time::{Duration, Instant};

use crate::clock::Clock;
use crate::port::RunSink;

/// Longest progress line in bytes.
pub const MAX_LINE_BYTES: usize = 512;

pub(crate) struct Progress<'a> {
    sink: &'a dyn RunSink,
    clock: &'a dyn Clock,
    interval: Duration,
    buf: String,
    last: Instant,
}

impl<'a> Progress<'a> {
    pub(crate) fn new(sink: &'a dyn RunSink, clock: &'a dyn Clock, interval: Duration) -> Self {
        Self {
            sink,
            clock,
            interval,
            buf: String::new(),
            last: clock.now(),
        }
    }

    /// Append a delta. Whitespace runs (newlines included) collapse to one space; text beyond
    /// [`MAX_LINE_BYTES`] since the last emission is dropped. Emits when the interval elapsed.
    pub(crate) fn push(&mut self, text: &str) {
        for ch in text.chars() {
            let ch = if ch.is_whitespace() || ch.is_control() {
                ' '
            } else {
                ch
            };
            if ch == ' ' && (self.buf.is_empty() || self.buf.ends_with(' ')) {
                continue;
            }
            if self.buf.len() + ch.len_utf8() > MAX_LINE_BYTES {
                break;
            }
            self.buf.push(ch);
        }
        if !self.buf.is_empty()
            && self.clock.now().saturating_duration_since(self.last) >= self.interval
        {
            self.flush();
        }
    }

    /// Emit what is buffered.
    pub(crate) fn flush(&mut self) {
        let line = self.buf.trim();
        if !line.is_empty() {
            self.sink.progress(line);
        }
        self.buf.clear();
        self.last = self.clock.now();
    }
}
