//! The filtering proxy of the destination policy.
//!
//! Camoufox is pointed at this proxy (loopback, ephemeral port) while private networks are refused. Every connection
//! the browser makes (navigations, redirect hops, sub-resources, pop-ups, WebSockets) arrives here as `CONNECT host:port`
//! or as an absolute-form HTTP request. The proxy resolves the host name ITSELF, judges every address with the
//! [`NetGuard`], and connects to the exact address it judged, so the browser never resolves a name of its own: a name
//! that answers differently the second time cannot move a connection to a private address.

use crate::policy::{NetGuard, host_port};
use std::net::SocketAddr;
use std::sync::Arc;
use std::time::Duration;
use tokio::io::{AsyncReadExt, AsyncWriteExt, copy_bidirectional};
use tokio::net::{TcpListener, TcpStream};

/// Largest request head accepted from the browser.
const MAX_HEAD: usize = 32 * 1024;
const IO_TIMEOUT: Duration = Duration::from_secs(20);
/// Pause after a failed accept: the usual cause (no free descriptor) needs a moment to pass.
const ACCEPT_PAUSE: Duration = Duration::from_millis(50);

/// A running proxy; it stops when dropped.
pub(crate) struct PinProxy {
    addr: SocketAddr,
    task: tokio::task::JoinHandle<()>,
}

impl Drop for PinProxy {
    fn drop(&mut self) {
        self.task.abort();
    }
}

impl PinProxy {
    pub(crate) async fn start(net: Arc<NetGuard>) -> std::io::Result<Self> {
        let listener = Arc::new(TcpListener::bind(("127.0.0.1", 0)).await?);
        let addr = listener.local_addr()?;
        let task = tokio::spawn(async move {
            accept_all(
                || {
                    let listener = listener.clone();
                    async move { listener.accept().await.map(|(stream, _)| stream) }
                },
                net,
            )
            .await;
        });
        Ok(Self { addr, task })
    }

    pub(crate) fn addr(&self) -> SocketAddr {
        self.addr
    }
}

/// Serves every connection `accept` yields, each in its own task. It never ends: every browser of the gateway keeps the
/// address of this one proxy, so a connection that could not be accepted costs that connection and nothing else.
async fn accept_all<F: Future<Output = std::io::Result<TcpStream>>>(
    accept: impl Fn() -> F,
    net: Arc<NetGuard>,
) -> std::convert::Infallible {
    loop {
        match accept().await {
            Ok(stream) => {
                let net = net.clone();
                tokio::spawn(async move {
                    let _ = serve(stream, net).await;
                });
            }
            Err(_) => tokio::time::sleep(ACCEPT_PAUSE).await,
        }
    }
}

async fn refuse(c: &mut TcpStream, status: &str, why: &str) -> std::io::Result<()> {
    let body = format!("{why}\n");
    c.write_all(
        format!(
            "HTTP/1.1 {status}\r\nContent-Type: text/plain\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
            body.len()
        )
        .as_bytes(),
    )
    .await?;
    c.shutdown().await
}

async fn read_head(c: &mut TcpStream) -> std::io::Result<(Vec<u8>, usize)> {
    let mut buf = Vec::new();
    let mut chunk = [0u8; 4096];
    loop {
        if let Some(end) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
            return Ok((buf, end + 4));
        }
        if buf.len() > MAX_HEAD {
            return Err(std::io::Error::other("request head too large"));
        }
        let n = tokio::time::timeout(IO_TIMEOUT, c.read(&mut chunk))
            .await
            .map_err(|_| std::io::Error::other("timed out"))??;
        if n == 0 {
            return Err(std::io::Error::other("closed"));
        }
        buf.extend_from_slice(&chunk[..n]);
    }
}

async fn serve(mut c: TcpStream, net: Arc<NetGuard>) -> std::io::Result<()> {
    let (buf, head_end) = read_head(&mut c).await?;
    let head = String::from_utf8_lossy(&buf[..head_end]).into_owned();
    let mut lines = head.split("\r\n");
    let first = lines.next().unwrap_or("");
    let mut parts = first.split(' ');
    let (method, target) = (parts.next().unwrap_or(""), parts.next().unwrap_or(""));
    let connect = method.eq_ignore_ascii_case("CONNECT");
    let url = if connect {
        format!("https://{target}/")
    } else {
        target.to_owned()
    };
    if !connect && !url.to_ascii_lowercase().starts_with("http://") {
        return refuse(
            &mut c,
            "400 Bad Request",
            "only absolute http URLs are proxied",
        )
        .await;
    }
    let Some((host, port)) = host_port(&url) else {
        return refuse(&mut c, "400 Bad Request", "unreadable address").await;
    };
    let addrs = match net.connect_addrs(&host, port).await {
        Ok(a) => a,
        Err(why) => return refuse(&mut c, "403 Forbidden", &why).await,
    };
    let mut upstream = None;
    for ip in addrs {
        if let Ok(Ok(s)) =
            tokio::time::timeout(IO_TIMEOUT, TcpStream::connect(SocketAddr::new(ip, port))).await
        {
            upstream = Some(s);
            break;
        }
    }
    let Some(mut upstream) = upstream else {
        return refuse(
            &mut c,
            "502 Bad Gateway",
            "the destination did not accept the connection",
        )
        .await;
    };
    if connect {
        c.write_all(b"HTTP/1.1 200 Connection Established\r\n\r\n")
            .await?;
        upstream.write_all(&buf[head_end..]).await?;
    } else {
        // Forward in origin form, one request per connection: the next request of this browser connection may name
        // another host, and every host must be judged on its own.
        let path = {
            let rest = &target["http://".len()..];
            rest.find('/')
                .map_or("/".to_owned(), |i| rest[i..].to_owned())
        };
        let mut out = format!("{method} {path} HTTP/1.1\r\n");
        for l in lines.filter(|l| !l.is_empty()) {
            let name = l.split(':').next().unwrap_or("").to_ascii_lowercase();
            if matches!(
                name.as_str(),
                "proxy-connection" | "connection" | "keep-alive" | "proxy-authorization"
            ) {
                continue;
            }
            out.push_str(l);
            out.push_str("\r\n");
        }
        out.push_str("Connection: close\r\n\r\n");
        upstream.write_all(out.as_bytes()).await?;
        upstream.write_all(&buf[head_end..]).await?;
    }
    let _ = copy_bidirectional(&mut c, &mut upstream).await;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};

    async fn origin_server(hits: Arc<AtomicUsize>) -> u16 {
        let l = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = l.local_addr().unwrap().port();
        tokio::spawn(async move {
            while let Ok((mut s, _)) = l.accept().await {
                hits.fetch_add(1, Ordering::SeqCst);
                let mut b = [0u8; 2048];
                let _ = s.read(&mut b).await;
                let _ = s
                    .write_all(
                        b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok",
                    )
                    .await;
            }
        });
        port
    }

    async fn via_proxy(proxy: SocketAddr, request: &str) -> String {
        let mut c = TcpStream::connect(proxy).await.unwrap();
        c.write_all(request.as_bytes()).await.unwrap();
        let mut out = String::new();
        let _ = tokio::time::timeout(Duration::from_secs(5), c.read_to_string(&mut out)).await;
        out
    }

    #[tokio::test]
    async fn a_failed_accept_does_not_stop_the_proxy() {
        let hits = Arc::new(AtomicUsize::new(0));
        let port = origin_server(hits.clone()).await;
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let calls = AtomicUsize::new(0);
        let net = Arc::new(NetGuard::new(true));
        let accept = || async {
            if calls.fetch_add(1, Ordering::SeqCst) == 0 {
                return Err(std::io::Error::other("too many open files"));
            }
            listener.accept().await.map(|(stream, _)| stream)
        };
        let request = format!("GET http://127.0.0.1:{port}/ HTTP/1.1\r\n\r\n");
        tokio::select! {
            _ = accept_all(accept, net) => unreachable!("the proxy stopped"),
            answer = via_proxy(addr, &request) => {
                assert!(answer.starts_with("HTTP/1.1 200"), "{answer}");
            }
        }
        assert_eq!(hits.load(Ordering::SeqCst), 1);
    }

    /// A name the BROWSER never resolves: the proxy resolves it, judges the answer and connects to that address.
    #[tokio::test]
    async fn the_proxy_connects_to_the_address_it_judged_and_refuses_private_answers() {
        let hits = Arc::new(AtomicUsize::new(0));
        let port = origin_server(hits.clone()).await;
        let resolver: crate::policy::Resolver =
            Arc::new(|_h, _p| Box::pin(async { Ok(vec!["127.0.0.1".parse().unwrap()]) }));
        let net = Arc::new(NetGuard::with_resolver(false, resolver));
        let proxy = PinProxy::start(net.clone()).await.unwrap();
        let req = format!(
            "GET http://rebind.example:{port}/x HTTP/1.1\r\nHost: rebind.example:{port}\r\n\r\n"
        );
        // A public-looking name that resolves to loopback: refused, and nothing reaches the server.
        let refused = via_proxy(proxy.addr(), &req).await;
        assert!(refused.starts_with("HTTP/1.1 403"), "{refused}");
        let tunnel = via_proxy(
            proxy.addr(),
            &format!("CONNECT rebind.example:{port} HTTP/1.1\r\n\r\n"),
        )
        .await;
        assert!(tunnel.starts_with("HTTP/1.1 403"), "{tunnel}");
        let literal = via_proxy(
            proxy.addr(),
            &format!("GET http://2130706433:{port}/ HTTP/1.1\r\n\r\n"),
        )
        .await;
        assert!(literal.starts_with("HTTP/1.1 403"), "{literal}");
        assert_eq!(hits.load(Ordering::SeqCst), 0);
        // With the owner's switch on, the same request is carried to the resolved address.
        net.set_allow_private(true);
        let ok = via_proxy(proxy.addr(), &req).await;
        assert!(ok.starts_with("HTTP/1.1 200") && ok.ends_with("ok"), "{ok}");
        assert_eq!(hits.load(Ordering::SeqCst), 1);
    }
}
