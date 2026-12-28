//! Frames nested as deep as the other side reads, and deeper.
#![allow(missing_docs)]

use codemcp_protocol::{Envelope, ErrorCode, parse_envelope};
use serde_json::{Value, json};

fn nested(levels: usize) -> Value {
    (1..levels).fold(json!({}), |v, _| json!({ "a": v }))
}

#[test]
fn a_message_that_could_not_be_read_is_refused_when_it_is_written() {
    let fits = Envelope::request("r1", "exec", nested(126));
    let line = fits.encode().unwrap();
    assert_eq!(parse_envelope(line.as_bytes()).unwrap(), fits);

    let deep = Envelope::request("r1", "exec", nested(127));
    assert_eq!(deep.encode().unwrap_err().code, ErrorCode::PayloadTooLarge);
}

#[test]
fn an_answer_that_is_nested_too_deeply_is_answered_with_an_error() {
    let request = Envelope::request("u7", "exec", json!({}));
    let line = Envelope::ok_response(&request, "g1", nested(300))
        .encode_response()
        .unwrap();
    let got = parse_envelope(line.as_bytes()).unwrap();
    assert_eq!(got.correlation_id.as_deref(), Some("u7"));
    assert_eq!(got.error.unwrap().code, ErrorCode::PayloadTooLarge);
}
