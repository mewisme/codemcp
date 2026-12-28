//! CodeMCP gateway.
//!
//! The extension owns this process: its stdin/stdout carry a tiny newline-delimited control channel (ready event,
//! ping, status) and the process exits when stdin closes, so it can never outlive the extension host. Windows talk to
//! it over an authenticated local pipe/socket served from [`run`]/[`conn`].

mod access;
pub mod attention;
pub(crate) mod auth;
pub mod backend;
pub mod browser_tools;
pub(crate) mod calls;
mod capabilities;
pub(crate) mod client_catalogs;
pub mod cloudflare;
pub mod config;
pub mod conn;
pub mod endpoint;
pub mod frames;
pub mod governance;
pub mod http;
pub mod hub;
pub mod local_http;
pub mod model_api;
pub mod nested;
pub mod oauth_hub;
pub mod oauth_manager;
pub mod oauth_origin;
pub mod operations;
pub mod origin;
pub mod pending;
pub mod plan_mode;
pub mod plan_tools;
pub mod policy;
pub mod product_telemetry;
pub(crate) mod profiles_ipc;
pub mod redial;
pub mod resources;
mod roots;
pub mod run;
mod shared_settings;
pub mod subagent;
pub mod switch;
pub mod telegram;
pub mod tokens;
mod tokens_ipc;
pub mod tools;
pub mod trace;
pub mod tunnel;
pub mod tunnel_http;
pub mod viewer;
pub mod wait;
#[cfg(windows)]
pub mod winsec;

use codemcp_protocol::{
    Envelope, ErrorCode, Kind, MAX_FRAME_BYTES, PROTOCOL_VERSION, ProtocolError, parse_envelope,
};
use serde_json::json;
use std::io::{BufRead, Write};

/// Crate version, kept in lock-step with the extensions by `scripts/sync-versions.mjs`.
pub const VERSION: &str = env!("CARGO_PKG_VERSION");

/// Handles one validated request and returns its response.
pub fn handle(request: &Envelope, response_id: &str) -> Envelope {
    match (request.kind, request.method.as_deref()) {
        (Kind::Request, Some("ping")) => Envelope::ok_response(
            request,
            response_id,
            json!({ "pong": true, "echo": request.payload }),
        ),
        (Kind::Request, Some("status")) => Envelope::ok_response(
            request,
            response_id,
            json!({
                "component": "gateway",
                "version": VERSION,
                "protocolVersion": PROTOCOL_VERSION,
                "pid": std::process::id(),
            }),
        ),
        (Kind::Request, Some(_)) => Envelope::error_response(
            Some(&request.id),
            response_id,
            ProtocolError::new(ErrorCode::UnknownMethod, "unknown method"),
        ),
        // Events from the owner are accepted and ignored; they never produce a response.
        _ => Envelope::event(response_id, "ignored", json!({})),
    }
}

/// Reads one line of at most [`MAX_FRAME_BYTES`]. Returns `Ok(None)` on EOF; `Err(())` on an oversize
/// line (the remainder is discarded so the stream stays in sync).
fn read_bounded_line(input: &mut impl BufRead) -> std::io::Result<Option<Result<Vec<u8>, ()>>> {
    let mut buf = Vec::new();
    loop {
        let chunk = input.fill_buf()?;
        if chunk.is_empty() {
            return Ok(if buf.is_empty() { None } else { Some(Ok(buf)) });
        }
        match chunk.iter().position(|b| *b == b'\n') {
            Some(i) => {
                let overflow = buf.len() + i > MAX_FRAME_BYTES;
                if !overflow {
                    buf.extend_from_slice(&chunk[..i]);
                }
                input.consume(i + 1);
                return Ok(Some(if overflow { Err(()) } else { Ok(buf) }));
            }
            None => {
                let n = chunk.len();
                if buf.len() + n > MAX_FRAME_BYTES {
                    input.consume(n);
                    // discard the rest of this line
                    loop {
                        let rest = input.fill_buf()?;
                        if rest.is_empty() {
                            return Ok(Some(Err(())));
                        }
                        if let Some(i) = rest.iter().position(|b| *b == b'\n') {
                            input.consume(i + 1);
                            return Ok(Some(Err(())));
                        }
                        let n = rest.len();
                        input.consume(n);
                    }
                }
                buf.extend_from_slice(chunk);
                input.consume(n);
            }
        }
    }
}

/// Runs the control loop until `input` reaches EOF. Returns the number of requests served.
pub fn serve(
    mut input: impl BufRead,
    mut output: impl Write,
    ready_extra: serde_json::Value,
) -> std::io::Result<u64> {
    let mut seq: u64 = 0;
    let mut next_id = move || {
        seq += 1;
        format!("g{seq}")
    };
    let emit = |env: &Envelope, out: &mut dyn Write| -> std::io::Result<()> {
        match env.encode() {
            Ok(line) => {
                out.write_all(line.as_bytes())?;
                out.write_all(b"\n")?;
                out.flush()
            }
            Err(_) => Ok(()),
        }
    };
    emit(
        &Envelope::event(&next_id(), "ready", {
            let mut p = json!({ "version": VERSION, "protocolVersion": PROTOCOL_VERSION, "pid": std::process::id() });
            if let (Some(m), Some(extra)) = (p.as_object_mut(), ready_extra.as_object()) {
                m.extend(extra.clone());
            }
            p
        }),
        &mut output,
    )?;
    let mut served = 0;
    while let Some(line) = read_bounded_line(&mut input)? {
        let response = match line {
            Err(()) => Envelope::error_response(
                None,
                &next_id(),
                ProtocolError::new(ErrorCode::PayloadTooLarge, "frame exceeds the size limit"),
            ),
            Ok(bytes) if bytes.iter().all(u8::is_ascii_whitespace) => continue,
            Ok(bytes) => match parse_envelope(&bytes) {
                Ok(req) => {
                    served += 1;
                    handle(&req, &next_id())
                }
                Err(e) => Envelope::error_response(None, &next_id(), e),
            },
        };
        if response.kind == Kind::Event {
            continue;
        }
        emit(&response, &mut output)?;
    }
    Ok(served)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Cursor;

    fn run(input: &[u8]) -> Vec<Envelope> {
        let mut out = Vec::new();
        serve(Cursor::new(input.to_vec()), &mut out, json!({})).unwrap();
        String::from_utf8(out)
            .unwrap()
            .lines()
            .map(|l| parse_envelope(l.as_bytes()).unwrap())
            .collect()
    }

    #[test]
    fn emits_ready_then_answers_ping_and_exits_on_eof() {
        let out = run(
            br#"{"v":1,"kind":"request","id":"a","method":"ping","payload":{"n":1}}
"#,
        );
        assert_eq!(out[0].method.as_deref(), Some("ready"));
        assert_eq!(out[1].correlation_id.as_deref(), Some("a"));
        assert_eq!(out[1].payload["echo"]["n"], 1);
    }

    #[test]
    fn unknown_method_and_malformed_frames_get_typed_errors_and_the_loop_survives() {
        let out = run(b"{\"v\":1,\"kind\":\"request\",\"id\":\"a\",\"method\":\"nope\",\"payload\":{}}\nnot json\n{\"v\":2}\n{\"v\":1,\"kind\":\"request\",\"id\":\"b\",\"method\":\"status\",\"payload\":{}}\n");
        let codes: Vec<_> = out
            .iter()
            .skip(1)
            .map(|e| e.error.as_ref().map(|x| x.code))
            .collect();
        assert_eq!(
            codes,
            vec![
                Some(ErrorCode::UnknownMethod),
                Some(ErrorCode::InvalidRequest),
                Some(ErrorCode::ProtocolMismatch),
                None
            ]
        );
        assert_eq!(out[4].payload["component"], "gateway");
    }

    #[test]
    fn oversize_line_is_rejected_without_losing_sync() {
        let mut input = vec![b'x'; MAX_FRAME_BYTES + 10];
        input.push(b'\n');
        input.extend_from_slice(
            br#"{"v":1,"kind":"request","id":"a","method":"ping","payload":{}}"#,
        );
        input.push(b'\n');
        let out = run(&input);
        assert_eq!(
            out[1].error.as_ref().unwrap().code,
            ErrorCode::PayloadTooLarge
        );
        assert_eq!(out[2].correlation_id.as_deref(), Some("a"));
    }
}
