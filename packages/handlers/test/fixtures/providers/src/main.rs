//! Reads cases, one JSON object a line, and writes each back with what the Rust's own code sent
//! and made of the answers: `check_api_key` (copied by `extract.ts`, its hosts pointed here) and
//! the crate's `ChatGptAuth` with this program as its issuer. A recorder on localhost takes each
//! request as its bytes came, answers the case's next scripted answer, and closes. The host each
//! request was meant for is the first segment of its path; it is put back, so a request reads as
//! it would have gone out.
mod keys;

use std::io::{BufRead, Write};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{SystemTime, UNIX_EPOCH};

use mergepatrol_core::Provider;
use mergepatrol_resolver::{ChatGptAuth, DeviceLogin};
use serde_json::{Map, Value, json};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;

static BASE: OnceLock<String> = OnceLock::new();

/// Where `keys.rs` sends what it would send to a provider: `{base}/{host}/{path}`.
pub(crate) fn base() -> String {
    BASE.get().expect("the recorder's address").clone()
}

fn now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| d.as_secs())
}

/// `{base}/host` back to `https://host`, raw and as a form encodes it.
fn restore(s: &str) -> String {
    let b = base();
    let enc = |s: &str| s.replace(':', "%3A").replace('/', "%2F");
    s.replace(&format!("{b}/"), "https://")
        .replace(&enc(&format!("{b}/")), &enc("https://"))
}

fn reason(status: u16) -> String {
    reqwest::StatusCode::from_u16(status)
        .expect("a status")
        .to_string()
}

async fn read_request(stream: &mut tokio::net::TcpStream) -> Value {
    let mut buf = Vec::new();
    let mut chunk = [0u8; 4096];
    let head_end = loop {
        let n = stream.read(&mut chunk).await.expect("a request");
        assert!(n > 0, "the client closed before its request ended");
        buf.extend_from_slice(&chunk[..n]);
        if let Some(i) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
            break i;
        }
    };
    let head = String::from_utf8(buf[..head_end].to_vec()).expect("a UTF-8 head");
    let mut lines = head.split("\r\n");
    let start: Vec<&str> = lines.next().expect("a request line").split(' ').collect();
    let mut headers = Map::new();
    let mut length = 0usize;
    for line in lines {
        let (k, v) = line.split_once(':').expect("a header");
        let (k, v) = (k.to_owned(), v.trim().to_owned());
        assert_eq!(k, k.to_lowercase(), "a header name as sent");
        if k == "content-length" {
            length = v.parse().expect("a length");
        }
        assert!(headers.insert(k, Value::String(v)).is_none(), "a header twice");
    }
    let mut body = buf[head_end + 4..].to_vec();
    while body.len() < length {
        let n = stream.read(&mut chunk).await.expect("a body");
        assert!(n > 0, "the body ended early");
        body.extend_from_slice(&chunk[..n]);
    }
    // The length is the body's as sent, which `fetch` sets from the body: kept out, as the host.
    assert_eq!(body.len(), length, "a body of its length");
    headers.remove("host");
    headers.remove("content-length");
    let path = start[1];
    let (host, rest) = path[1..].split_once('/').expect("a host in the path");
    json!({
        "method": start[0],
        "url": restore(&format!("https://{host}/{rest}")),
        "headers": headers,
        "body": restore(&String::from_utf8(body).expect("a UTF-8 body")),
    })
}

/// Serves `answers` in turn, a connection each, keeping each request.
async fn recorder(listener: TcpListener, answers: Vec<Value>, seen: Arc<Mutex<Vec<Value>>>) {
    for answer in answers {
        let (mut stream, _) = listener.accept().await.expect("a connection");
        let request = read_request(&mut stream).await;
        seen.lock().expect("the requests").push(request);
        let status = answer["status"].as_u64().expect("a status") as u16;
        let body = answer["body"].as_str().expect("a body");
        let head = format!(
            "HTTP/1.1 {}\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n",
            reason(status),
            body.len()
        );
        stream.write_all(head.as_bytes()).await.expect("an answer");
        stream.write_all(body.as_bytes()).await.expect("an answer");
        stream.shutdown().await.ok();
    }
}

fn provider(name: &str) -> Provider {
    match name {
        "anthropic" => Provider::Anthropic,
        "openai" => Provider::OpenAi,
        "openrouter" => Provider::OpenRouter,
        _ => panic!("no provider {name}"),
    }
}

async fn run(case: &Value) -> Value {
    let listener = TcpListener::bind("127.0.0.1:0").await.expect("a port");
    BASE.set(format!("http://{}", listener.local_addr().expect("an address")))
        .ok();
    assert_eq!(
        base(),
        format!("http://{}", listener.local_addr().expect("an address")),
        "one recorder address for the program: run each case in its own process"
    );
    let seen = Arc::new(Mutex::new(Vec::new()));
    let answers = case["answers"].as_array().expect("answers").clone();
    let server = tokio::spawn(recorder(listener, answers, Arc::clone(&seen)));
    let call = &case["call"];
    let result = if let Some(c) = call.get("check") {
        let p = provider(c["provider"].as_str().expect("a provider"));
        match keys::check_api_key(p, c["key"].as_str().expect("a key")).await {
            Ok(keys::KeyCheck::Valid) => json!({ "valid": true }),
            Ok(keys::KeyCheck::Invalid(why)) => json!({ "invalid": why }),
            Err(e) => json!({ "error": restore(&format!("{e:#}")) }),
        }
    } else {
        let auth = ChatGptAuth::new(&format!("{}/auth.openai.com", base()));
        if call.get("start").is_some() {
            let t0 = now();
            match auth.start().await {
                Ok(device) => {
                    let mut v = serde_json::to_value(&device).expect("a device");
                    let at = v["expires_at"].as_u64().expect("an expiry");
                    v["expires_at"] = json!(at - t0);
                    v["verification_url"] =
                        json!(restore(v["verification_url"].as_str().expect("a URL")));
                    json!({ "device": v, "expires_in_from": "the start's now" })
                }
                Err(e) => json!({ "error": restore(&format!("{e:#}")) }),
            }
        } else {
            let device: DeviceLogin =
                serde_json::from_value(call["poll"]["device"].clone()).expect("a device");
            match auth.poll(&device).await {
                Ok(None) => json!("pending"),
                Ok(Some(login)) => json!({
                    "login": serde_json::to_string(&login).expect("a login"),
                    "hint": login.hint(),
                }),
                Err(e) => json!({ "error": restore(&format!("{e:#}")) }),
            }
        }
    };
    server.abort();
    let requests = seen.lock().expect("the requests").clone();
    json!({ "name": case["name"], "requests": requests, "result": result })
}

fn main() {
    // One case: the recorder's address is the program's, so each case is its own process.
    let mut line = String::new();
    std::io::stdin()
        .lock()
        .read_line(&mut line)
        .expect("a case");
    let case: Value = serde_json::from_str(&line).expect("a case");
    let out = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .expect("a runtime")
        .block_on(run(&case));
    let mut stdout = std::io::stdout().lock();
    writeln!(stdout, "{out}").expect("stdout");
}
