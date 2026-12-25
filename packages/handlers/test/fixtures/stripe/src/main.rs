//! Reads cases, one JSON object a line, and writes each back with `rust`: what the Rust's own
//! Stripe client sent and made of the answer. A call's case names the call, its arguments, and
//! the answer the socket gives each request (`status` and `body`, or `"close"` to hang up unread);
//! `rust.requests` is every request as it arrived, `rust.result` the call's `Ok` or its error as
//! `{e:#}` shows it, which is what the route answers the user. A `verify` case is a signature
//! check: `rust.result` is whether it holds.
mod stripe;

use std::io::{BufRead, Read, Write};
use std::net::{TcpListener, TcpStream};
use std::sync::{Arc, Mutex};

use serde_json::{Value, json};

use crate::stripe::{Stripe, StripeConfig};

/// Where the copied client sends what it would send Stripe.
pub(crate) const RECORDER: &str = "http://127.0.0.1:47171";

/// The store's `Subscription`, as `crates/store/src/billing.rs` has it.
#[derive(Clone, Debug)]
pub struct Subscription {
    pub customer: String,
    pub id: String,
    pub item: String,
    pub status: String,
    pub quantity: u32,
    pub trial_end: Option<i64>,
}

#[derive(Default)]
struct Socket {
    answer: Option<Value>,
    requests: Vec<Value>,
}

/// One request off the wire: the request line, every header in order, the body's bytes.
fn read_request(stream: &mut TcpStream) -> Option<(String, String, Vec<(String, String)>, Vec<u8>)> {
    let mut buf = Vec::new();
    let mut byte = [0u8; 1];
    while !buf.ends_with(b"\r\n\r\n") {
        if stream.read(&mut byte).ok()? == 0 {
            return None;
        }
        buf.push(byte[0]);
    }
    let head = String::from_utf8(buf).ok()?;
    let mut lines = head.split("\r\n");
    let mut line = lines.next()?.split(' ');
    let method = line.next()?.to_owned();
    let path = line.next()?.to_owned();
    let headers: Vec<(String, String)> = lines
        .filter(|l| !l.is_empty())
        .filter_map(|l| l.split_once(": "))
        .map(|(k, v)| (k.to_ascii_lowercase(), v.to_owned()))
        .collect();
    let length = headers
        .iter()
        .find(|(k, _)| k == "content-length")
        .and_then(|(_, v)| v.parse::<usize>().ok())
        .unwrap_or(0);
    let mut body = vec![0u8; length];
    stream.read_exact(&mut body).ok()?;
    Some((method, path, headers, body))
}

fn serve(listener: TcpListener, socket: Arc<Mutex<Socket>>) {
    for stream in listener.incoming() {
        let Ok(mut stream) = stream else { continue };
        let Some((method, path, headers, body)) = read_request(&mut stream) else {
            continue;
        };
        let answer = {
            let mut s = socket.lock().unwrap();
            s.requests.push(json!({
                "method": method,
                "path": path,
                "headers": headers,
                "body": String::from_utf8_lossy(&body),
            }));
            s.answer.clone().unwrap_or(Value::Null)
        };
        if answer == "close" {
            continue;
        }
        let body = answer["body"].as_str().unwrap_or_default();
        let reply = format!(
            "HTTP/1.1 {} Whatever\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{}",
            answer["status"].as_u64().unwrap_or(200),
            body.len(),
            body
        );
        let _ = stream.write_all(reply.as_bytes());
    }
}

fn stripe(case: &Value) -> Stripe {
    let s = |k: &str, or: &str| case[k].as_str().unwrap_or(or).to_owned();
    Stripe::new(StripeConfig {
        secret_key: s("secret_key", "sk_test_fixture"),
        webhook_secret: s("webhook_secret", "whsec_fixture"),
        price: s("price", "price_fixture"),
    })
}

fn subscription(v: &Value) -> Subscription {
    Subscription {
        customer: v["customer"].as_str().unwrap().into(),
        id: v["id"].as_str().unwrap().into(),
        item: v["item"].as_str().unwrap().into(),
        status: v["status"].as_str().unwrap().into(),
        quantity: v["quantity"].as_u64().unwrap() as u32,
        trial_end: v["trial_end"].as_i64(),
    }
}

async fn call(case: &Value) -> Value {
    let stripe = stripe(case);
    let a = &case["args"];
    let s = |k: &str| a[k].as_str().unwrap().to_owned();
    let shown = |r: anyhow::Result<Value>| match r {
        Ok(v) => json!({ "ok": v }),
        Err(e) => json!({ "err": format!("{e:#}") }),
    };
    match case["call"].as_str().unwrap() {
        "checkout" => shown(
            stripe
                .checkout(
                    a["installation_id"].as_u64().unwrap(),
                    a["customer"].as_str(),
                    a["seats"].as_u64().unwrap() as u32,
                    a["trial_days"].as_u64().map(|d| d as u32),
                    &s("success_url"),
                    &s("cancel_url"),
                )
                .await
                .map(Value::from),
        ),
        "portal" => shown(
            stripe
                .portal(&s("customer"), &s("return_url"))
                .await
                .map(Value::from),
        ),
        "subscription" => shown(stripe.subscription(&s("id")).await.map(|(s, installation)| {
            json!({
                "subscription": {
                    "customer": s.customer,
                    "id": s.id,
                    "item": s.item,
                    "status": s.status,
                    "quantity": s.quantity,
                    "trial_end": s.trial_end,
                },
                "installation_id": installation,
            })
        })),
        "set_seats" => shown(
            stripe
                .set_seats(&subscription(&a["subscription"]), a["seats"].as_u64().unwrap() as u32)
                .await
                .map(|()| Value::Null),
        ),
        "verify" => {
            let body = hex::decode(s("body_hex")).unwrap();
            let ok = stripe.verify(&s("header"), &body, a["now"].as_i64().unwrap());
            json!({ "ok": ok })
        }
        other => panic!("no call {other}"),
    }
}

#[tokio::main(flavor = "current_thread")]
async fn main() {
    let listener = TcpListener::bind(RECORDER.trim_start_matches("http://")).unwrap();
    let socket = Arc::new(Mutex::new(Socket::default()));
    let serving = socket.clone();
    std::thread::spawn(move || serve(listener, serving));
    let stdout = std::io::stdout();
    let mut out = stdout.lock();
    for line in std::io::stdin().lock().lines() {
        let mut case: Value = serde_json::from_str(&line.unwrap()).unwrap();
        {
            let mut s = socket.lock().unwrap();
            s.answer = Some(case["answer"].clone());
            s.requests.clear();
        }
        let result = call(&case).await;
        let requests = std::mem::take(&mut socket.lock().unwrap().requests);
        case["rust"] = json!({ "requests": requests, "result": result });
        writeln!(out, "{case}").unwrap();
    }
}
