#!/bin/sh
# Copies `check_api_key` again, asks the Rust program every case, each in a process of its own
# (its recorder's address is the program's), and records what that was made from, which
# `providers.test.ts` checks: run it after a change to crates/resolver's `keys.rs` or
# `chatgpt.rs`, or to the cases. No request leaves localhost. Scratch (cargo's build) goes to
# $CARGO_TARGET_DIR, by default under /tmp.
set -eu
cd "$(dirname "$0")"
TARGET="${CARGO_TARGET_DIR:-/tmp/providers-fixtures/target}"
node extract.ts > src/keys.rs
CARGO_TARGET_DIR="$TARGET" cargo build --offline --locked -q
: > expected.jsonl
node cases.ts | while IFS= read -r line; do
  printf '%s\n' "$line" | "$TARGET/debug/providers-fixtures" >> expected.jsonl
done
node inputs.ts > inputs.sha256
