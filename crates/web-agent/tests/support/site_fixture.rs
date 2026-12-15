//! TEST DOUBLE: a local HTTP server imitating one chat site (the page is a mock HTML document under
//! `tests/fixtures/`, plus an optional JSON session endpoint). The test scripts its behaviour through `set`, and
//! reads what the page recorded.
#![allow(dead_code, missing_docs)]

use serde_json::{Value, json};
use std::io::{Read, Write};
use std::net::{TcpListener, TcpStream};
use std::sync::{Arc, Mutex};

#[derive(Default)]
struct State {
    script: serde_json::Map<String, Value>,
    clicks: usize,
    stops: usize,
    unsafe_enters: usize,
    menu_enters: usize,
    sends: Vec<Value>,
    approval_clicks: usize,
    row_clicks: usize,
}

/// What a fixture serves besides the control endpoints.
#[derive(Clone, Copy)]
pub struct Site {
    /// The mock page.
    pub page: &'static str,
    /// Paths (query stripped) that return the page.
    pub page_paths: &'static [&'static str],
    /// A JSON session endpoint: its path and the body returned while signed in (401 otherwise).
    pub auth: Option<(&'static str, &'static str)>,
}

#[derive(Clone)]
pub struct Fixture {
    pub origin: String,
    state: Arc<Mutex<State>>,
}

impl Fixture {
    pub fn start(site: Site) -> Self {
        let l = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = l.local_addr().unwrap().port();
        let state = Arc::new(Mutex::new(State::default()));
        let st = state.clone();
        std::thread::spawn(move || {
            for stream in l.incoming() {
                let Ok(s) = stream else { continue };
                let st = st.clone();
                std::thread::spawn(move || serve(s, &st, site));
            }
        });
        let f = Self {
            origin: format!("http://127.0.0.1:{port}"),
            state,
        };
        f.set(json!({}));
        f
    }

    /// Replaces the behaviour script (defaults: connected CodeMCP connector, signed in, a 300 ms answer).
    pub fn set(&self, overrides: Value) {
        let mut m = serde_json::Map::new();
        for (k, v) in [
            ("connector", json!("CodeMCP")),
            ("connected", json!(true)),
            ("auth", json!(true)),
            ("gen_ms", json!(300)),
            ("app_id", json!("asdk_app_test")),
            ("incognito", json!(true)),
            ("enabled", json!(true)),
        ] {
            m.insert(k.to_owned(), v);
        }
        if let Value::Object(o) = overrides {
            m.extend(o);
        }
        self.state.lock().unwrap().script = m;
    }

    pub fn clicks(&self) -> usize {
        self.state.lock().unwrap().clicks
    }
    pub fn unsafe_enters(&self) -> usize {
        self.state.lock().unwrap().unsafe_enters
    }
    /// Enter presses that chose a menu entry.
    pub fn menu_enters(&self) -> usize {
        self.state.lock().unwrap().menu_enters
    }
    pub fn stops(&self) -> usize {
        self.state.lock().unwrap().stops
    }
    /// Clicks on an approval/confirmation control (the driver must never make one).
    pub fn approval_clicks(&self) -> usize {
        self.state.lock().unwrap().approval_clicks
    }
    /// Clicks on a connector row or toggle in a menu (the adapter must never make one).
    pub fn row_clicks(&self) -> usize {
        self.state.lock().unwrap().row_clicks
    }
    pub fn sends(&self) -> Vec<Value> {
        self.state.lock().unwrap().sends.clone()
    }
}

fn serve(mut s: TcpStream, st: &Mutex<State>, site: Site) {
    let mut buf = Vec::new();
    let mut chunk = [0u8; 4096];
    let head_end = loop {
        let n = s.read(&mut chunk).unwrap_or(0);
        if n == 0 {
            return;
        }
        buf.extend_from_slice(&chunk[..n]);
        if let Some(p) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
            break p + 4;
        }
    };
    let head = String::from_utf8_lossy(&buf[..head_end]).to_string();
    let len = head
        .lines()
        .find_map(|l| {
            l.to_ascii_lowercase()
                .strip_prefix("content-length:")
                .map(|v| v.trim().parse::<usize>().unwrap_or(0))
        })
        .unwrap_or(0);
    while buf.len() < head_end + len {
        let n = s.read(&mut chunk).unwrap_or(0);
        if n == 0 {
            break;
        }
        buf.extend_from_slice(&chunk[..n]);
    }
    let body = String::from_utf8_lossy(&buf[head_end..]).to_string();
    let mut first = head.lines().next().unwrap_or("").split_whitespace();
    let (method, path) = (first.next().unwrap_or(""), first.next().unwrap_or("/"));
    let path = path.split('?').next().unwrap_or("/");
    let host_is_localhost = head
        .lines()
        .any(|l| l.to_ascii_lowercase().starts_with("host: localhost"));
    let (status, ctype, out) = {
        let mut g = st.lock().unwrap();
        match (method, path) {
            ("GET", "/__script") => (
                "200 OK",
                "application/json",
                Value::Object(g.script.clone()).to_string(),
            ),
            ("GET", p) if site.auth.is_some_and(|(path, _)| path == p) => {
                if g.script.get("auth") == Some(&json!(true)) {
                    let body = site.auth.map_or("", |(_, b)| b);
                    ("200 OK", "application/json", body.to_owned())
                } else {
                    ("401 Unauthorized", "application/json", "{}".to_owned())
                }
            }
            ("POST", "/__approval_click") => {
                g.approval_clicks += 1;
                ("200 OK", "text/plain", String::new())
            }
            ("POST", "/__row_click") => {
                g.row_clicks += 1;
                ("200 OK", "text/plain", String::new())
            }
            ("POST", "/__click") => {
                g.clicks += 1;
                ("200 OK", "text/plain", String::new())
            }
            ("POST", "/__enter_unsafe") => {
                g.unsafe_enters += 1;
                ("200 OK", "text/plain", String::new())
            }
            ("POST", "/__enter_menu") => {
                g.menu_enters += 1;
                ("200 OK", "text/plain", String::new())
            }
            ("POST", "/__stop") => {
                g.stops += 1;
                ("200 OK", "text/plain", String::new())
            }
            ("POST", "/__send") => {
                g.sends
                    .push(serde_json::from_str(&body).unwrap_or(Value::Null));
                ("200 OK", "text/plain", String::new())
            }
            ("GET", _) if host_is_localhost => (
                "200 OK",
                "text/html",
                "<title>elsewhere</title>elsewhere".to_owned(),
            ),
            ("GET", "/blank") => ("200 OK", "text/html", "<title>blank</title>".to_owned()),
            ("GET", p) if site.page_paths.contains(&p) => {
                ("200 OK", "text/html", site.page.to_owned())
            }
            _ => ("404 Not Found", "text/plain", String::new()),
        }
    };
    let _ = write!(
        s,
        "HTTP/1.1 {status}\r\nContent-Type: {ctype}; charset=utf-8\r\nCache-Control: no-store\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{out}",
        out.len()
    );
    // Close politely (FIN, then drain) so an unread tail can never turn into a reset that eats the response.
    let _ = s.flush();
    let _ = s.shutdown(std::net::Shutdown::Write);
    let _ = s.set_read_timeout(Some(std::time::Duration::from_millis(200)));
    while s.read(&mut chunk).map(|n| n > 0).unwrap_or(false) {}
}
