#!/bin/sh
# Regenerates the fixtures from the Rust, then records what they were made from, which
# `shapes.test.ts` checks: run it after a change to crates/web/src, crates/core or bodies.py.
# Scratch (cargo's build) goes to $CARGO_TARGET_DIR, by default under /tmp.
set -eu
cd "$(dirname "$0")"
node serde/views.ts > serde/src/views.rs
python3 bodies.py > /dev/null
(cd serde && CARGO_TARGET_DIR="${CARGO_TARGET_DIR:-/tmp/routes-author/target}" \
  cargo run --offline --locked -q < ../bodies.jsonl > ../bodies.rust.jsonl)
node inputs.ts > inputs.sha256
