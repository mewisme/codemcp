//! The protocol connection against an in-memory browser end: no browser needed.
#![allow(missing_docs)]

use codemcp_camoufox::conn::Connection;
use codemcp_camoufox::error::Error;
use serde_json::json;
use std::time::Duration;
use tokio::io::AsyncWriteExt;
use tokio::sync::broadcast::error::RecvError;

const LIMIT: Duration = Duration::from_secs(10);

#[tokio::test]
async fn the_end_of_the_pipe_reaches_subscribers_and_waiting_calls() {
    let (ours, theirs) = tokio::io::duplex(1 << 16);
    let (read, write) = tokio::io::split(ours);
    let conn = std::sync::Arc::new(Connection::new(write, read));
    let mut events = conn.subscribe();
    let call = tokio::spawn({
        let conn = conn.clone();
        async move { conn.call(None, "Browser.getInfo", json!({}), LIMIT).await }
    });
    tokio::task::yield_now().await;
    drop(theirs);
    let received = tokio::time::timeout(LIMIT, events.recv()).await.unwrap();
    assert!(matches!(received, Err(RecvError::Closed)), "{received:?}");
    let called = tokio::time::timeout(LIMIT, call).await.unwrap().unwrap();
    assert!(matches!(called, Err(Error::Closed(_))), "{called:?}");
    let late = tokio::time::timeout(LIMIT, conn.subscribe().recv()).await;
    assert!(matches!(late.unwrap(), Err(RecvError::Closed)));
}

#[tokio::test]
async fn a_browser_that_stopped_reading_holds_neither_a_call_nor_the_close() {
    // The other end stays open and never reads.
    let (ours, _theirs) = tokio::io::duplex(16);
    let (read, write) = tokio::io::split(ours);
    let conn = Connection::new(write, read);
    let short = Duration::from_millis(200);
    let params = json!({"text": "x".repeat(1024)});
    let called = tokio::time::timeout(LIMIT, conn.call(None, "Page.insertText", params, short))
        .await
        .expect("the call was held by the full pipe");
    assert!(matches!(called, Err(Error::Timeout(_))), "{called:?}");
    let next = tokio::time::timeout(LIMIT, conn.call(None, "Browser.getInfo", json!({}), short))
        .await
        .expect("a later call was held behind the first");
    assert!(matches!(next, Err(Error::Timeout(_))), "{next:?}");
    tokio::time::timeout(LIMIT, conn.send_close())
        .await
        .expect("the close was held by the full pipe");
}

#[tokio::test(flavor = "multi_thread")]
async fn a_large_frame_in_small_pieces_is_read_in_time() {
    let (ours, mut theirs) = tokio::io::duplex(4096);
    let (read, write) = tokio::io::split(ours);
    let conn = Connection::new(write, read);
    let mut events = conn.subscribe();
    let picture = "x".repeat(20 * 1024 * 1024);
    let mut bytes = Vec::new();
    // Two frames end in one piece, and the large one spans thousands.
    for (method, data) in [("A.large", picture.as_str()), ("A.small", "y")] {
        serde_json::to_writer(
            &mut bytes,
            &json!({"method": method, "params": {"data": data}}),
        )
        .unwrap();
        bytes.push(0);
    }
    let send = tokio::spawn(async move {
        theirs.write_all(&bytes).await.unwrap();
        theirs
    });
    // Searching all that was read after every piece takes minutes here.
    let received = tokio::time::timeout(Duration::from_secs(30), async {
        let large = events.recv().await.unwrap();
        let small = events.recv().await.unwrap();
        (large, small)
    })
    .await
    .expect("the frame took too long");
    assert_eq!(received.0.method, "A.large");
    assert_eq!(received.0.params["data"].as_str(), Some(picture.as_str()));
    assert_eq!(received.1.method, "A.small");
    assert_eq!(received.1.params["data"], "y");
    drop(send);
}
