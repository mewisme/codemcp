use std::sync::{Arc, Mutex};

use super::*;

fn recorder() -> (Post, Arc<Mutex<Vec<Request>>>) {
    let log: Arc<Mutex<Vec<Request>>> = Arc::default();
    let sink = Arc::clone(&log);
    let post: Post = Arc::new(move |request| {
        sink.lock().unwrap().push(request);
        Box::pin(async {})
    });
    (post, log)
}

fn on() -> Settings {
    Settings {
        enabled: true,
        anonymous_id: Some("abc".into()),
        channel: "insiders".into(),
        ..Settings::default()
    }
}

#[tokio::test]
async fn nothing_leaves_until_the_owner_agrees() {
    let (post, log) = recorder();
    let t = Telemetry::new("1.2.3", Some("https://example.test/"), post);
    t.record(&Event::new("runtime.started"));
    tokio::task::yield_now().await;
    assert!(log.lock().unwrap().is_empty());
    // The event was still counted locally, for a report.
    assert_eq!(t.seen(), vec!["runtime.started".to_owned()]);
    assert!(!t.active());
}

#[tokio::test]
async fn a_build_without_an_address_never_sends() {
    let (post, log) = recorder();
    let t = Telemetry::new("1.2.3", None, post);
    t.configure(on());
    t.record(&Event::new("runtime.started"));
    tokio::task::yield_now().await;
    assert!(log.lock().unwrap().is_empty());
    assert!(!t.active());
}

#[tokio::test]
async fn an_address_that_cannot_be_reached_is_no_address() {
    for url in [
        "",
        "  ",
        "http://example.test",
        "https://",
        "https:///v1",
        "example.test",
        "https://user@example.test",
    ] {
        let (post, log) = recorder();
        let t = Telemetry::new("1.2.3", Some(url), post);
        t.configure(on());
        t.record(&Event::new("runtime.started"));
        tokio::task::yield_now().await;
        assert!(!t.active(), "{url:?}");
        assert!(log.lock().unwrap().is_empty(), "{url:?}");
    }
    assert_eq!(
        service_address(Some("http://127.0.0.1:81/")),
        Some("http://127.0.0.1:81".into())
    );
}

#[tokio::test]
async fn consented_events_go_once_per_distinct_event() {
    let (post, log) = recorder();
    let t = Telemetry::new("1.2.3", Some("https://example.test/"), post);
    assert!(t.configure(on()));
    assert!(!t.configure(on()), "only the change to on is a turn-on");
    t.record(
        &Event::new("operation.completed")
            .command("read_file")
            .feature("read")
            .duration_ms(7),
    );
    t.record(
        &Event::new("operation.completed")
            .command("read_file")
            .feature("read")
            .duration_ms(9),
    );
    t.record(
        &Event::failure("operation.completed")
            .command("read_file")
            .feature("read")
            .code("timeout"),
    );
    tokio::task::yield_now().await;
    let sent = log.lock().unwrap();
    assert_eq!(
        sent.len(),
        2,
        "a success and a failure are different events"
    );
    assert_eq!(
        sent[0].url,
        "https://example.test/v1/products/codemcp/events"
    );
    let body: Value = serde_json::from_str(&sent[0].body).unwrap();
    let wire = &body["events"][0];
    assert_eq!(body["schema"], 1);
    assert_eq!(wire["interface"], "vscode");
    assert_eq!(wire["channel"], "insiders");
    assert_eq!(wire["anonymous_id"], "abc");
    assert_eq!(wire["command"], "read_file");
    assert_eq!(wire["duration_ms"], 7);
    assert_eq!(wire["success"], true);
    let failed: Value = serde_json::from_str(&sent[1].body).unwrap();
    assert_eq!(failed["events"][0]["error_code"], "timeout");
    assert_eq!(failed["events"][0]["success"], false);
}

#[tokio::test]
async fn turning_it_off_forgets_the_install_id_and_stops_sending() {
    let (post, log) = recorder();
    let t = Telemetry::new("1", Some("https://example.test"), post);
    t.configure(on());
    t.configure(Settings {
        enabled: false,
        anonymous_id: Some("abc".into()),
        ..Settings::default()
    });
    assert!(t.settings().anonymous_id.is_none());
    t.record(&Event::new("runtime.started"));
    tokio::task::yield_now().await;
    assert!(log.lock().unwrap().is_empty());
}

#[tokio::test]
async fn a_run_sends_at_most_the_cap() {
    let (post, log) = recorder();
    let t = Telemetry::new("1", Some("https://example.test"), post);
    t.configure(on());
    for i in 0..(MAX_PER_RUN + 50) {
        t.record(&Event::new("operation.completed").command(&format!("tool_{i}")));
    }
    tokio::task::yield_now().await;
    assert_eq!(log.lock().unwrap().len(), MAX_PER_RUN);
    assert_eq!(t.seen().len(), MAX_PER_RUN);
}

#[test]
fn a_window_can_only_ask_for_its_own_events_with_plain_tokens() {
    assert!(Event::from_window("install.completed", Some("win32-x64"), true, None).is_some());
    assert!(
        Event::from_window("operation.completed", None, true, None).is_none(),
        "the gateway owns this one"
    );
    assert!(Event::from_window("runtime.started", None, true, None).is_none());
    assert!(
        Event::from_window("background.completed", Some("C:\\Users\\me\\x"), true, None).is_none()
    );
    assert!(Event::from_window("background.completed", Some("a b"), true, None).is_none());
    assert!(
        Event::from_window("background.completed", Some(&"a".repeat(65)), true, None).is_none()
    );
    let failed = Event::from_window(
        "integration.bootstrap.completed",
        Some("native"),
        false,
        Some("my secret text"),
    )
    .unwrap();
    assert_eq!(
        failed.error_code.as_deref(),
        Some("internal"),
        "free text never becomes a code"
    );
}

#[test]
fn every_protocol_code_maps_into_the_closed_set() {
    use ErrorCode::*;
    for code in [
        NotActive,
        WorkspaceChanged,
        UntrustedWorkspace,
        ApprovalDenied,
        Cancelled,
        DeadlineExceeded,
        RemoteDisconnected,
        UnsupportedCapability,
        TransportUnavailable,
        ProtocolMismatch,
        PayloadTooLarge,
        InvalidRequest,
        UnknownMethod,
        Conflict,
        RateLimited,
        Internal,
    ] {
        assert!(ERROR_CODES.contains(&code_of(code)), "{code:?}");
    }
}

#[test]
fn strings_are_clipped_on_a_character_boundary() {
    let (post, _) = recorder();
    let t = Telemetry::new("1", Some("https://example.test"), post);
    let long = "é".repeat(100);
    let body = t.body(&Event::new("x").feature(&long), &on());
    let feature = body["events"][0]["feature"].as_str().unwrap();
    assert!(feature.len() <= 128 && !feature.is_empty());
    assert!(
        body["events"][0].get("command").is_none(),
        "absent fields are omitted"
    );
}

#[test]
fn timestamps_are_rfc3339_utc() {
    assert_eq!(rfc3339(0), "1970-01-01T00:00:00Z");
    assert_eq!(rfc3339(1_700_000_000), "2023-11-14T22:13:20Z");
    assert_eq!(rfc3339(951_782_400), "2000-02-29T00:00:00Z");
}

fn u16_at(b: &[u8], i: usize) -> usize {
    usize::from(u16::from_le_bytes([b[i], b[i + 1]]))
}

fn u32_at(b: &[u8], i: usize) -> usize {
    u32::from_le_bytes([b[i], b[i + 1], b[i + 2], b[i + 3]]) as usize
}

#[test]
fn the_zip_reads_back_through_its_central_directory() {
    let files = vec![
        ReportFile {
            name: "manifest.json".into(),
            data: b"{\"a\":1}".to_vec(),
        },
        ReportFile {
            name: "logs/events.txt".into(),
            data: "é\nline".as_bytes().to_vec(),
        },
        ReportFile {
            name: "empty.txt".into(),
            data: Vec::new(),
        },
    ];
    let zip = zip_stored(&files).unwrap();
    let eocd = zip.len() - 22;
    assert_eq!(u32_at(&zip, eocd), 0x0605_4b50);
    assert_eq!(u16_at(&zip, eocd + 10), 3);
    let mut at = u32_at(&zip, eocd + 16);
    for file in &files {
        assert_eq!(u32_at(&zip, at), 0x0201_4b50);
        assert_eq!(u32_at(&zip, at + 16), crc32fast::hash(&file.data) as usize);
        let (size, name_len) = (u32_at(&zip, at + 24), u16_at(&zip, at + 28));
        assert_eq!(size, file.data.len());
        assert_eq!(&zip[at + 46..at + 46 + name_len], file.name.as_bytes());
        let local = u32_at(&zip, at + 42);
        assert_eq!(u32_at(&zip, local), 0x0403_4b50);
        let data_at = local + 30 + u16_at(&zip, local + 26) + u16_at(&zip, local + 28);
        assert_eq!(&zip[data_at..data_at + size], file.data.as_slice());
        at += 46 + name_len;
    }
}
