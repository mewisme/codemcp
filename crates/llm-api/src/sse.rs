//! Incremental Server-Sent Events parser.
//!
//! Follows the WHATWG EventSource rules: lines end with LF, CR or CRLF (also when CR and LF
//! arrive in different chunks); `:`-lines are comments; several `data` lines join with `\n`;
//! `event`, `id` and `retry` fields are recognised; a leading BOM is ignored. Lines are
//! buffered as bytes and decoded once complete, so a UTF-8 sequence split across chunks is
//! intact. Invalid UTF-8 is replaced with U+FFFD. An event still open when the stream ends
//! (no blank line) is discarded, as the specification says.

use std::time::Duration;

use thiserror::Error;

/// Default longest single line: 1 MiB.
pub const DEFAULT_MAX_LINE_BYTES: usize = 1024 * 1024;
/// Default largest event payload (data + event name): 4 MiB.
pub const DEFAULT_MAX_EVENT_BYTES: usize = 4 * 1024 * 1024;

/// Size caps.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct SseLimits {
    /// Longest accepted line in bytes.
    pub max_line_bytes: usize,
    /// Largest accepted event (`data` plus `event` name) in bytes.
    pub max_event_bytes: usize,
}

impl Default for SseLimits {
    fn default() -> Self {
        Self {
            max_line_bytes: DEFAULT_MAX_LINE_BYTES,
            max_event_bytes: DEFAULT_MAX_EVENT_BYTES,
        }
    }
}

/// A cap was exceeded; the parser must not be used afterwards.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Error)]
pub enum SseError {
    /// A line exceeded [`SseLimits::max_line_bytes`].
    #[error("SSE line exceeds the {0} byte cap")]
    LineTooLong(usize),
    /// An event exceeded [`SseLimits::max_event_bytes`].
    #[error("SSE event exceeds the {0} byte cap")]
    EventTooLarge(usize),
}

/// One dispatched event.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct SseEvent {
    /// `event:` name, when given.
    pub event: Option<String>,
    /// Joined `data:` lines.
    pub data: String,
    /// `id:` value, when given.
    pub id: Option<String>,
}

/// The incremental parser. Feed chunks with [`SseParser::push`].
#[derive(Debug, Default)]
pub struct SseParser {
    limits: SseLimits,
    line: Vec<u8>,
    skip_lf: bool,
    at_start: bool,
    data: String,
    has_data: bool,
    event: Option<String>,
    id: Option<String>,
    event_bytes: usize,
    retry: Option<Duration>,
}

impl SseParser {
    /// A parser with the given caps.
    pub fn new(limits: SseLimits) -> Self {
        Self {
            limits,
            at_start: true,
            ..Self::default()
        }
    }

    /// Last `retry:` value the server sent (reconnection hint; this client never reconnects).
    pub fn retry(&self) -> Option<Duration> {
        self.retry
    }

    /// Feed bytes; completed events are appended to `out`.
    pub fn push(&mut self, chunk: &[u8], out: &mut Vec<SseEvent>) -> Result<(), SseError> {
        let mut i = 0;
        while i < chunk.len() {
            if self.skip_lf {
                self.skip_lf = false;
                if chunk[i] == b'\n' {
                    i += 1;
                    continue;
                }
            }
            match chunk[i..].iter().position(|&b| b == b'\n' || b == b'\r') {
                None => {
                    self.append(&chunk[i..])?;
                    break;
                }
                Some(p) => {
                    self.append(&chunk[i..i + p])?;
                    if chunk[i + p] == b'\r' {
                        self.skip_lf = true;
                    }
                    i += p + 1;
                    self.finish_line(out)?;
                }
            }
        }
        Ok(())
    }

    fn append(&mut self, bytes: &[u8]) -> Result<(), SseError> {
        if self.line.len() + bytes.len() > self.limits.max_line_bytes {
            return Err(SseError::LineTooLong(self.limits.max_line_bytes));
        }
        self.line.extend_from_slice(bytes);
        Ok(())
    }

    fn finish_line(&mut self, out: &mut Vec<SseEvent>) -> Result<(), SseError> {
        let mut raw = std::mem::take(&mut self.line);
        if self.at_start {
            self.at_start = false;
            if raw.starts_with(&[0xEF, 0xBB, 0xBF]) {
                raw.drain(..3);
            }
        }
        if raw.is_empty() {
            self.dispatch(out);
            self.line = raw;
            return Ok(());
        }
        if raw[0] == b':' {
            raw.clear();
            self.line = raw;
            return Ok(());
        }
        let (name, value) = match raw.iter().position(|&b| b == b':') {
            Some(p) => {
                let v = &raw[p + 1..];
                (&raw[..p], v.strip_prefix(b" ").unwrap_or(v))
            }
            None => (&raw[..], &raw[raw.len()..]),
        };
        match name {
            b"data" => {
                self.event_bytes += value.len() + 1;
                if self.event_bytes > self.limits.max_event_bytes {
                    return Err(SseError::EventTooLarge(self.limits.max_event_bytes));
                }
                self.data.push_str(&String::from_utf8_lossy(value));
                self.data.push('\n');
                self.has_data = true;
            }
            b"event" => {
                self.event_bytes += value.len();
                if self.event_bytes > self.limits.max_event_bytes {
                    return Err(SseError::EventTooLarge(self.limits.max_event_bytes));
                }
                self.event = Some(String::from_utf8_lossy(value).into_owned());
            }
            b"id" => {
                if !value.contains(&0) {
                    self.id = Some(String::from_utf8_lossy(value).into_owned());
                }
            }
            b"retry" => {
                if !value.is_empty()
                    && value.iter().all(u8::is_ascii_digit)
                    && let Ok(ms) = String::from_utf8_lossy(value).parse::<u64>()
                {
                    self.retry = Some(Duration::from_millis(ms));
                }
            }
            _ => {}
        }
        raw.clear();
        self.line = raw;
        Ok(())
    }

    fn dispatch(&mut self, out: &mut Vec<SseEvent>) {
        let event = self.event.take();
        let id = self.id.take();
        self.event_bytes = 0;
        if !self.has_data {
            self.data.clear();
            return;
        }
        self.has_data = false;
        let mut data = std::mem::take(&mut self.data);
        data.pop();
        out.push(SseEvent { event, data, id });
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const SAMPLE: &str = concat!(
        "\u{feff}: comment line\r\n",
        "event: message_start\r\n",
        "data: {\"t\":\"héllo 😀 wörld\"}\r\n",
        "\r\n",
        "data: line one\n",
        "data: line two\n",
        "id: 7\n",
        "\n",
        "retry: 1500\r",
        "data\r",
        "\r",
        "event: bare\rdata:no-space\r\r",
        ": trailing comment\n",
        "data: 日本語🙂\n\n",
        "data:  two spaces\n\n",
    );

    fn parse_all(chunks: &[&[u8]]) -> (Vec<SseEvent>, Option<Duration>) {
        let mut p = SseParser::new(SseLimits::default());
        let mut out = Vec::new();
        for c in chunks {
            p.push(c, &mut out).unwrap();
        }
        (out, p.retry())
    }

    #[test]
    fn parses_reference_stream() {
        let (ev, retry) = parse_all(&[SAMPLE.as_bytes()]);
        assert_eq!(retry, Some(Duration::from_millis(1500)));
        assert_eq!(ev.len(), 6);
        assert_eq!(ev[0].event.as_deref(), Some("message_start"));
        assert_eq!(ev[0].data, "{\"t\":\"héllo 😀 wörld\"}");
        assert_eq!(ev[1].data, "line one\nline two");
        assert_eq!(ev[1].id.as_deref(), Some("7"));
        // `data` with no colon and an empty value dispatches an empty event.
        assert_eq!(ev[2].data, "");
        assert_eq!(ev[3].event.as_deref(), Some("bare"));
        assert_eq!(ev[3].data, "no-space");
        assert_eq!(ev[4].data, "日本語🙂");
        assert_eq!(ev[5].data, " two spaces");
    }

    #[test]
    fn every_single_split_matches_whole() {
        let bytes = SAMPLE.as_bytes();
        let (whole, _) = parse_all(&[bytes]);
        for cut in 0..=bytes.len() {
            let (got, _) = parse_all(&[&bytes[..cut], &bytes[cut..]]);
            assert_eq!(got, whole, "split at {cut}");
        }
    }

    #[test]
    fn every_double_split_and_byte_at_a_time() {
        let bytes = SAMPLE.as_bytes();
        let (whole, _) = parse_all(&[bytes]);
        let singles: Vec<&[u8]> = bytes.chunks(1).collect();
        assert_eq!(parse_all(&singles).0, whole);
        for a in 0..bytes.len() {
            for b in a..=bytes.len() {
                let (got, _) = parse_all(&[&bytes[..a], &bytes[a..b], &bytes[b..]]);
                assert_eq!(got, whole, "splits at {a},{b}");
            }
        }
    }

    #[test]
    fn crlf_split_between_chunks_is_one_terminator() {
        let (ev, _) = parse_all(&[b"data: a\r", b"\n\r", b"\ndata: b\n\n"]);
        assert_eq!(
            ev.iter().map(|e| e.data.as_str()).collect::<Vec<_>>(),
            ["a", "b"]
        );
    }

    #[test]
    fn open_event_at_eof_is_discarded() {
        let (ev, _) = parse_all(&[b"data: complete\n\ndata: partial\n"]);
        assert_eq!(ev.len(), 1);
    }

    #[test]
    fn caps_are_enforced() {
        let mut p = SseParser::new(SseLimits {
            max_line_bytes: 16,
            max_event_bytes: 20,
        });
        let mut out = Vec::new();
        assert_eq!(
            p.push(b"data: 0123456789abcdefXYZ", &mut out),
            Err(SseError::LineTooLong(16))
        );
        let mut p = SseParser::new(SseLimits {
            max_line_bytes: 16,
            max_event_bytes: 20,
        });
        assert_eq!(
            p.push(b"data: 0123456789\ndata: 0123456789\n", &mut out),
            Err(SseError::EventTooLarge(20))
        );
    }

    #[test]
    fn invalid_utf8_is_replaced_not_fatal() {
        let (ev, _) = parse_all(&[b"data: a\xFFb\n\n"]);
        assert_eq!(ev[0].data, "a\u{fffd}b");
    }
}
