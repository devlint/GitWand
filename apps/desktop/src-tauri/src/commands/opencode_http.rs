//! A small HTTP/1.1 and event-stream client for the private `opencode serve`
//! GitWand starts on 127.0.0.1. Only the loopback address is ever dialled, one
//! request per connection (`Connection: close`), HTTP Basic auth. The password
//! lives only in the `Authorization` header: it is never in an error, in the
//! `Debug` output or in argv.

#![allow(dead_code)] // first caller: the OpenCode driver (Task 7)

use std::fmt;
use std::io::{BufRead, BufReader, Read, Write};
use std::net::{IpAddr, Ipv4Addr, SocketAddr, TcpStream};
use std::time::Duration;

use serde_json::Value;

use super::opencode_run::basic_auth;

const BODY_CAP: usize = 4 * 1024 * 1024;
const EVENT_CAP: usize = 1024 * 1024;
const HEADER_LINE_CAP: usize = 16 * 1024;
const HEADER_COUNT_CAP: usize = 100;
const REQUEST_TIMEOUT: Duration = Duration::from_secs(5);
/// A stream is idle between events; OpenCode sends heartbeats well inside this.
const SSE_IDLE_TIMEOUT: Duration = Duration::from_secs(120);

pub(crate) struct Loopback {
    port: u16,
    auth: String,
    timeout: Duration,
    sse_idle: Duration,
}

impl fmt::Debug for Loopback {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("Loopback")
            .field("port", &self.port)
            .field("auth", &"<redacted>")
            .finish()
    }
}

struct Head {
    status: u16,
    chunked: bool,
    length: Option<usize>,
}

impl Loopback {
    pub(crate) fn new(port: u16, password: &str) -> Self {
        Loopback {
            port,
            auth: basic_auth(password),
            timeout: REQUEST_TIMEOUT,
            sse_idle: SSE_IDLE_TIMEOUT,
        }
    }

    /// Shorter timeouts, for tests and for callers that want a tighter bound.
    pub(crate) fn with_timeouts(mut self, timeout: Duration, sse_idle: Duration) -> Self {
        self.timeout = timeout;
        self.sse_idle = sse_idle;
        self
    }

    fn connect(&self, read_timeout: Duration) -> Result<TcpStream, String> {
        let addr = SocketAddr::new(IpAddr::V4(Ipv4Addr::LOCALHOST), self.port);
        let stream = TcpStream::connect_timeout(&addr, self.timeout)
            .map_err(|e| format!("cannot reach the local OpenCode server: {e}"))?;
        stream
            .set_read_timeout(Some(read_timeout))
            .and_then(|_| stream.set_write_timeout(Some(self.timeout)))
            .map_err(|e| format!("socket setup failed: {e}"))?;
        Ok(stream)
    }

    fn send(
        &self,
        stream: &mut TcpStream,
        method: &str,
        path: &str,
        body: Option<&Value>,
        accept: &str,
    ) -> Result<(), String> {
        check_method(method)?;
        check_path(path)?;
        let payload = match body {
            Some(v) => Some(serde_json::to_vec(v).map_err(|e| format!("bad request body: {e}"))?),
            None => None,
        };
        let mut head = format!(
            "{method} {path} HTTP/1.1\r\nHost: 127.0.0.1:{}\r\nAuthorization: {}\r\nAccept: {accept}\r\nConnection: close\r\n",
            self.port, self.auth
        );
        if let Some(p) = &payload {
            head.push_str(&format!(
                "Content-Type: application/json\r\nContent-Length: {}\r\n",
                p.len()
            ));
        } else if method != "GET" {
            head.push_str("Content-Length: 0\r\n");
        }
        head.push_str("\r\n");
        let mut out = head.into_bytes();
        if let Some(p) = payload {
            out.extend_from_slice(&p);
        }
        stream
            .write_all(&out)
            .and_then(|_| stream.flush())
            .map_err(|e| format!("request failed: {e}"))
    }

    pub(crate) fn request(
        &self,
        method: &str,
        path: &str,
        body: Option<&Value>,
    ) -> Result<(u16, String), String> {
        let mut stream = self.connect(self.timeout)?;
        self.send(&mut stream, method, path, body, "application/json")?;
        let mut reader = BufReader::new(stream);
        let head = read_head(&mut reader)?;
        let mut body_reader = body_reader(reader, &head);
        let mut data = Vec::new();
        body_reader
            .by_ref()
            .take(BODY_CAP as u64 + 1)
            .read_to_end(&mut data)
            .map_err(|e| format!("reading the response failed: {e}"))?;
        if data.len() > BODY_CAP {
            return Err("the response is larger than 4 MiB".into());
        }
        Ok((head.status, String::from_utf8_lossy(&data).into_owned()))
    }

    pub(crate) fn sse(
        &self,
        path: &str,
        on_data: &mut dyn FnMut(&str) -> bool,
    ) -> Result<(), String> {
        let mut stream = self.connect(self.sse_idle)?;
        self.send(&mut stream, "GET", path, None, "text/event-stream")?;
        let mut reader = BufReader::new(stream);
        let head = read_head(&mut reader)?;
        if head.status != 200 {
            return Err(format!("the event stream answered HTTP {}", head.status));
        }
        let mut body = BufReader::new(body_reader(reader, &head));
        let mut data = String::new();
        let mut has_data = false;
        let mut skipped = false;
        loop {
            let mut line = Vec::new();
            let (n, overflow) = read_line_capped(&mut body, &mut line, EVENT_CAP)
                .map_err(|e| format!("reading the event stream failed: {e}"))?;
            if n == 0 {
                return Ok(()); // EOF; an unfinished event is dropped
            }
            if overflow {
                skipped = true;
            }
            while matches!(line.last(), Some(b'\n' | b'\r')) {
                line.pop();
            }
            if line.is_empty() {
                if has_data && !skipped && !on_data(&data) {
                    return Ok(());
                }
                data.clear();
                has_data = false;
                skipped = false;
                continue;
            }
            if line[0] == b':' || skipped {
                continue;
            }
            let (field, value) = match line.iter().position(|&b| b == b':') {
                Some(i) => {
                    let v = &line[i + 1..];
                    (&line[..i], v.strip_prefix(b" ").unwrap_or(v))
                }
                None => (&line[..], &line[..0]),
            };
            if field == b"data" {
                if has_data {
                    data.push('\n');
                }
                data.push_str(&String::from_utf8_lossy(value));
                has_data = true;
                if data.len() > EVENT_CAP {
                    skipped = true;
                    data.clear();
                }
            }
        }
    }
}

fn check_method(method: &str) -> Result<(), String> {
    if !method.is_empty() && method.bytes().all(|b| b.is_ascii_uppercase()) {
        Ok(())
    } else {
        Err("refused: not an HTTP method".into())
    }
}

fn check_path(path: &str) -> Result<(), String> {
    if !path.starts_with("/api/")
        || path.contains("..")
        || path
            .bytes()
            .any(|b| b.is_ascii_whitespace() || b.is_ascii_control())
    {
        return Err("refused: not a local API path".into());
    }
    Ok(())
}

/// Reads one line of at most `cap` bytes into `buf`; the rest of a longer line
/// is read and dropped. Returns (bytes consumed, whether the line overflowed).
fn read_line_capped<R: BufRead>(
    r: &mut R,
    buf: &mut Vec<u8>,
    cap: usize,
) -> std::io::Result<(usize, bool)> {
    let mut total = 0;
    let mut overflow = false;
    loop {
        let chunk = match r.fill_buf() {
            Ok(c) => c,
            Err(e) if e.kind() == std::io::ErrorKind::Interrupted => continue,
            Err(e) => return Err(e),
        };
        if chunk.is_empty() {
            return Ok((total, overflow));
        }
        let (take, done) = match chunk.iter().position(|&b| b == b'\n') {
            Some(i) => (i + 1, true),
            None => (chunk.len(), false),
        };
        if buf.len() + take > cap {
            overflow = true;
        } else {
            buf.extend_from_slice(&chunk[..take]);
        }
        r.consume(take);
        total += take;
        if done {
            return Ok((total, overflow));
        }
    }
}

fn read_head<R: BufRead>(r: &mut R) -> Result<Head, String> {
    let mut line = Vec::new();
    let io = |e: std::io::Error| format!("reading the response failed: {e}");
    let (n, over) = read_line_capped(r, &mut line, HEADER_LINE_CAP).map_err(io)?;
    if n == 0 || over {
        return Err("the local server sent no valid response".into());
    }
    let status_line = String::from_utf8_lossy(&line).into_owned();
    let mut parts = status_line.trim_end().split(' ');
    let status = match (
        parts.next(),
        parts.next().and_then(|s| s.parse::<u16>().ok()),
    ) {
        (Some(v), Some(code)) if v.starts_with("HTTP/1.") => code,
        _ => return Err("the local server sent no valid response".into()),
    };
    let mut head = Head {
        status,
        chunked: false,
        length: None,
    };
    for _ in 0..HEADER_COUNT_CAP {
        let mut h = Vec::new();
        let (n, over) = read_line_capped(r, &mut h, HEADER_LINE_CAP).map_err(io)?;
        if n == 0 || over {
            return Err("the local server sent an invalid header".into());
        }
        let text = String::from_utf8_lossy(&h).into_owned();
        let text = text.trim_end();
        if text.is_empty() {
            return Ok(head);
        }
        if let Some((name, value)) = text.split_once(':') {
            let value = value.trim();
            match name.trim().to_ascii_lowercase().as_str() {
                "transfer-encoding" if value.to_ascii_lowercase().contains("chunked") => {
                    head.chunked = true
                }
                "content-length" => head.length = value.parse().ok(),
                _ => {}
            }
        }
    }
    Err("the local server sent too many headers".into())
}

fn body_reader<R: BufRead + 'static>(r: R, head: &Head) -> Box<dyn Read> {
    if head.chunked {
        Box::new(Chunked {
            r,
            left: 0,
            done: false,
        })
    } else if let Some(n) = head.length {
        Box::new(r.take(n as u64))
    } else {
        Box::new(r)
    }
}

/// Decodes `Transfer-Encoding: chunked`.
struct Chunked<R: BufRead> {
    r: R,
    left: usize,
    done: bool,
}

impl<R: BufRead> Read for Chunked<R> {
    fn read(&mut self, out: &mut [u8]) -> std::io::Result<usize> {
        use std::io::{Error, ErrorKind};
        if self.done || out.is_empty() {
            return Ok(0);
        }
        if self.left == 0 {
            let mut line = Vec::new();
            let (n, over) = read_line_capped(&mut self.r, &mut line, 256)?;
            if n == 0 || over {
                return Err(Error::new(ErrorKind::UnexpectedEof, "bad chunk size"));
            }
            let text = String::from_utf8_lossy(&line).into_owned();
            let size = text.trim().split(';').next().unwrap_or("");
            let size = usize::from_str_radix(size, 16)
                .map_err(|_| Error::new(ErrorKind::InvalidData, "bad chunk size"))?;
            if size == 0 {
                self.done = true;
                return Ok(0);
            }
            self.left = size;
        }
        let want = out.len().min(self.left);
        let n = self.r.read(&mut out[..want])?;
        if n == 0 {
            return Err(Error::new(ErrorKind::UnexpectedEof, "chunk cut short"));
        }
        self.left -= n;
        if self.left == 0 {
            let mut crlf = Vec::new();
            read_line_capped(&mut self.r, &mut crlf, 8)?;
        }
        Ok(n)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::net::TcpListener;
    use std::sync::mpsc;
    use std::thread;

    const PASSWORD: &str = "s3cret-pw-xyz";

    fn lb(port: u16) -> Loopback {
        Loopback::new(port, PASSWORD)
            .with_timeouts(Duration::from_millis(400), Duration::from_millis(400))
    }

    /// Serves one connection: records the request head+body, then `respond`.
    fn serve(
        respond: impl FnOnce(&mut TcpStream) + Send + 'static,
    ) -> (u16, mpsc::Receiver<String>) {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let (tx, rx) = mpsc::channel();
        thread::spawn(move || {
            let (mut s, _) = listener.accept().unwrap();
            s.set_read_timeout(Some(Duration::from_millis(300))).ok();
            let mut got = Vec::new();
            let mut buf = [0u8; 4096];
            loop {
                match s.read(&mut buf) {
                    Ok(0) | Err(_) => break,
                    Ok(n) => {
                        got.extend_from_slice(&buf[..n]);
                        let t = String::from_utf8_lossy(&got).into_owned();
                        if let Some(i) = t.find("\r\n\r\n") {
                            let len = t
                                .lines()
                                .find_map(|l| l.strip_prefix("Content-Length: "))
                                .and_then(|v| v.trim().parse::<usize>().ok())
                                .unwrap_or(0);
                            if got.len() >= i + 4 + len {
                                break;
                            }
                        }
                    }
                }
            }
            tx.send(String::from_utf8_lossy(&got).into_owned()).ok();
            respond(&mut s);
        });
        (port, rx)
    }

    fn chunk(s: &mut TcpStream, data: &[u8]) {
        let _ = s.write_all(format!("{:x}\r\n", data.len()).as_bytes());
        let _ = s.write_all(data);
        let _ = s.write_all(b"\r\n");
    }

    const SSE_HEAD: &[u8] =
        b"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nTransfer-Encoding: chunked\r\n\r\n";

    #[test]
    fn request_sends_basic_auth_and_json() {
        let (port, rx) = serve(|s| {
            let _ = s.write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 5\r\n\r\nhello");
        });
        let body = serde_json::json!({"a": 1});
        let (status, text) = lb(port).request("POST", "/api/x", Some(&body)).unwrap();
        assert_eq!((status, text.as_str()), (200, "hello"));
        let req = rx.recv().unwrap();
        assert!(req.starts_with("POST /api/x HTTP/1.1\r\n"));
        assert!(req.contains(&format!("Authorization: {}\r\n", basic_auth(PASSWORD))));
        assert!(req.contains("Authorization: Basic "));
        assert!(req.contains("Content-Type: application/json\r\n"));
        assert!(req.ends_with("{\"a\":1}"));
    }

    #[test]
    fn request_reads_a_chunked_body() {
        let (port, _rx) = serve(|s| {
            let _ = s.write_all(b"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n");
            chunk(s, b"hel");
            chunk(s, b"lo world");
            let _ = s.write_all(b"0\r\n\r\n");
        });
        let (status, text) = lb(port).request("GET", "/api/x", None).unwrap();
        assert_eq!((status, text.as_str()), (200, "hello world"));
    }

    #[test]
    fn request_maps_401() {
        let (port, _rx) = serve(|s| {
            let _ = s.write_all(b"HTTP/1.1 401 Unauthorized\r\nContent-Length: 2\r\n\r\nno");
        });
        let (status, text) = lb(port).request("GET", "/api/x", None).unwrap();
        assert_eq!((status, text.as_str()), (401, "no"));
    }

    #[test]
    fn request_times_out_on_a_silent_server() {
        let (port, _rx) = serve(|s| {
            thread::sleep(Duration::from_millis(900));
            let _ = s.write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 0\r\n\r\n");
        });
        let started = std::time::Instant::now();
        let err = lb(port).request("GET", "/api/x", None).unwrap_err();
        assert!(started.elapsed() < Duration::from_millis(850), "{err}");
        assert!(err.contains("failed"), "{err}");
    }

    #[test]
    fn sse_splits_events_and_skips_heartbeats() {
        let (port, _rx) = serve(|s| {
            let _ = s.write_all(SSE_HEAD);
            chunk(s, b"data: {\"a\":1}\n\n");
            chunk(s, b": heartbeat\n\n");
            chunk(s, b"data: spl");
            chunk(s, b"it\n\n");
            chunk(s, b"data: x\ndata: y\n\n");
            let _ = s.write_all(b"0\r\n\r\n");
        });
        let mut seen = Vec::new();
        lb(port)
            .sse("/api/event", &mut |d| {
                seen.push(d.to_string());
                true
            })
            .unwrap();
        assert_eq!(seen, vec!["{\"a\":1}", "split", "x\ny"]);
    }

    #[test]
    fn sse_caps_an_oversized_event() {
        let (port, _rx) = serve(|s| {
            let _ = s.write_all(SSE_HEAD);
            let mut big = b"data: ".to_vec();
            big.extend(std::iter::repeat_n(b'z', 2 * 1024 * 1024));
            big.extend_from_slice(b"\n\n");
            for part in big.chunks(64 * 1024) {
                chunk(s, part);
            }
            chunk(s, b"data: after\n\n");
            let _ = s.write_all(b"0\r\n\r\n");
        });
        let mut seen = Vec::new();
        lb(port)
            .with_timeouts(Duration::from_secs(5), Duration::from_secs(5))
            .sse("/api/event", &mut |d| {
                seen.push(d.to_string());
                true
            })
            .unwrap();
        assert_eq!(seen, vec!["after"]);
    }

    #[test]
    fn sse_stops_when_on_data_returns_false() {
        let (port, _rx) = serve(|s| {
            let _ = s.write_all(SSE_HEAD);
            chunk(s, b"data: 1\n\ndata: 2\n\ndata: 3\n\n");
            let _ = s.write_all(b"0\r\n\r\n");
        });
        let mut seen = Vec::new();
        lb(port)
            .sse("/api/event", &mut |d| {
                seen.push(d.to_string());
                seen.len() < 2
            })
            .unwrap();
        assert_eq!(seen, vec!["1", "2"]);
    }

    #[test]
    fn refuses_a_path_with_crlf_or_dotdot() {
        let c = lb(1);
        for p in [
            "/api/x\r\nHost: evil",
            "/api/../etc",
            "/other",
            "/api/a b",
            "/api/x\n",
        ] {
            assert!(check_path(p).is_err(), "{p:?}");
            assert!(c.request("GET", p, None).is_err(), "{p:?}");
        }
        assert!(check_path("/api/session/ses_1?directory=%2Ftmp").is_ok());
        assert!(check_method("GET\r\nX").is_err());
    }

    #[test]
    fn an_error_never_contains_the_password() {
        let c = lb(1);
        let debug = format!("{c:?}");
        assert!(!debug.contains(PASSWORD) && !debug.contains(&basic_auth(PASSWORD)));
        let mut errs = vec![
            c.request("GET", "/api/x", None).unwrap_err(),
            c.request("GET", "/bad", None).unwrap_err(),
        ];
        let (port, _rx) = serve(|s| {
            let _ = s.write_all(b"garbage\r\n\r\n");
        });
        errs.push(lb(port).request("GET", "/api/x", None).unwrap_err());
        let (port, _rx) = serve(|_| {});
        errs.push(lb(port).sse("/api/x", &mut |_| true).unwrap_err());
        for e in errs {
            assert!(!e.contains(PASSWORD) && !e.contains("Basic"), "{e}");
        }
    }
}
