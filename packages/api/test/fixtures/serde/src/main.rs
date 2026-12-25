//! Reads fixtures, one JSON object a line (`{"type": ..., "json": ...}` and anything else), and
//! writes each back with `rust`: the fixture's JSON as the Rust's type reads and writes it, or
//! `error`: why serde refused it.
mod views;

use std::io::{BufRead, Write};

pub(crate) fn through<T: serde::Serialize + serde::de::DeserializeOwned>(
    json: &str,
) -> Result<String, String> {
    let value: T = serde_json::from_str(json).map_err(|e| e.to_string())?;
    serde_json::to_string(&value).map_err(|e| e.to_string())
}

/// A query or a form, as axum's `Query` and `Form` read one: `serde_urlencoded`. Written back as
/// JSON, to show what it read.
pub(crate) fn urlencoded<T: serde::Serialize + serde::de::DeserializeOwned>(
    text: &str,
) -> Result<String, String> {
    let value: T = serde_urlencoded::from_str(text).map_err(|e| e.to_string())?;
    serde_json::to_string(&value).map_err(|e| e.to_string())
}

fn main() {
    let stdin = std::io::stdin();
    let mut out = std::io::stdout();
    for line in stdin.lock().lines() {
        let line = line.unwrap();
        if line.trim().is_empty() {
            continue;
        }
        let mut fixture: serde_json::Map<String, serde_json::Value> =
            serde_json::from_str(&line).unwrap();
        let ty = fixture["type"].as_str().unwrap().to_owned();
        let json = fixture["json"].as_str().unwrap().to_owned();
        match views::roundtrip(&ty, &json) {
            Ok(rust) => fixture.insert("rust".into(), rust.into()),
            Err(error) => fixture.insert("error".into(), error.into()),
        };
        writeln!(out, "{}", serde_json::Value::Object(fixture)).unwrap();
    }
}
