// Writes the table's cases: each a delivery's event and body, for the Rust and the TypeScript.
// Run: node gen-cases.mjs table-cases.json, then `rust-table.rs` over it for rust-table.json.
import { writeFileSync } from "node:fs";

const out = process.argv[2];
const inst = '"installation":{"id":7}';
const repo = '"repository":{"id":42,"full_name":"o/r","default_branch":"main"}';
const base = `${inst},${repo}`;
const cases = [];
const add = (name, event, body) => cases.push({ name, event, body });

// push
const push = (ref, commits, extra = "") =>
  `{"ref":"${ref}",${base},"commits":[${commits}]${extra}}`;
const C = ".mergeloop/mergeloop.yml";
const L = ".mergepatrol/mergepatrol.yml";
const commit = (added = [], removed = [], modified = []) =>
  JSON.stringify({ id: "c", added, removed, modified, message: "m" });
add("push to a topic branch", "push", push("refs/heads/topic", ""));
add("push to the default branch", "push", push("refs/heads/main", ""));
add("push adds the config file", "push", push("refs/heads/main", commit([C])));
add("push adds the config file on a topic", "push", push("refs/heads/topic", commit([C])));
add("push of another file", "push", push("refs/heads/main", commit(["a.txt"])));
add(
  "push adds the file and another",
  "push",
  push("refs/heads/main", `${commit([C])},${commit(["a.txt"])}`),
);
add("push moves the legacy file", "push", push("refs/heads/main", commit([C], [L])));
add("push removes the file", "push", push("refs/heads/main", commit([], [C])));
add(
  "push adds then removes the legacy",
  "push",
  push("refs/heads/main", `${commit([C])},${commit([], [L])}`),
);
add("push removes the legacy only", "push", push("refs/heads/main", commit([], [L])));
add(
  "push adds then removes the file",
  "push",
  push("refs/heads/main", `${commit([C])},${commit([], [C])}`),
);
add("push removes both", "push", push("refs/heads/main", `${commit([], [C])},${commit([], [L])}`));
add("push removes both in one", "push", push("refs/heads/main", commit([], [C, L])));
add("push modifies the legacy file", "push", push("refs/heads/main", commit([], [], [L])));
add(
  "push removes then adds the file",
  "push",
  push("refs/heads/main", `${commit([], [C])},${commit([C])}`),
);
add("push of a tag", "push", push("refs/tags/v1", commit([C])));
add(
  "push without a default branch",
  "push",
  `{"ref":"refs/heads/main",${inst},"repository":{"id":42,"full_name":"o/r"},"commits":[${commit([C])}]}`,
);
add("push whose commits are no list", "push", `{"ref":"refs/heads/main",${base},"commits":{}}`);
add("push without commits", "push", `{"ref":"refs/heads/main",${base}}`);
add(
  "push whose added is no list",
  "push",
  push("refs/heads/main", `{"added":"${C}","removed":[],"modified":[]}`),
);
add(
  "push whose files are not strings",
  "push",
  push("refs/heads/main", `{"added":[1,null,{"p":"${C}"}],"removed":[],"modified":[]}`),
);
add(
  "push names the file with escapes",
  "push",
  push("refs/heads/main", `{"added":["\\u002emergeloop\\/mergeloop.yml"]}`),
);
add("push whose ref is no string", "push", `{"ref":7,${base},"commits":[${commit([C])}]}`);
add("push of a branch named like a path", "push", push("refs/heads/a/b", ""));
add("push whose ref is refs/heads/", "push", push("refs/heads/", ""));

// pull_request
const pr = (action, prBody, extra = "") =>
  `{"action":"${action}",${base},"pull_request":${prBody}${extra}}`;
const own = '{"number":3,"state":"open","head":{"sha":"s3","repo":{"full_name":"o/r"}}}';
const fork = '{"number":3,"state":"open","head":{"sha":"s3","repo":{"full_name":"fork/r"}}}';
const label = ',"label":{"name":"mp"}';
add("labeled, own PR, open", "pull_request", pr("labeled", own, label));
add("labeled, fork PR, open", "pull_request", pr("labeled", fork, label));
add(
  "labeled, fork PR, closed",
  "pull_request",
  pr("labeled", fork.replace("open", "closed"), label),
);
add(
  "labeled, head repo gone",
  "pull_request",
  pr("labeled", '{"number":3,"state":"open","head":{"sha":"s3","repo":null}}', label),
);
add(
  "labeled, head repo missing",
  "pull_request",
  pr("labeled", '{"number":3,"state":"open","head":{"sha":"s3"}}', label),
);
add(
  "labeled, head repo name no string",
  "pull_request",
  pr("labeled", '{"number":3,"state":"open","head":{"sha":"s3","repo":{"full_name":5}}}', label),
);
add("labeled, no label", "pull_request", pr("labeled", fork));
add("labeled, label name no string", "pull_request", pr("labeled", fork, ',"label":{"name":1}'));
add(
  "labeled, fork, no head sha",
  "pull_request",
  pr("labeled", '{"number":3,"state":"open","head":{"repo":{"full_name":"fork/r"}}}', label),
);
add("unlabeled", "pull_request", pr("unlabeled", fork, label));
// The labelling's time, which the queue pins a fork's head at: the payload's `updated_at`.
const timed = (body) =>
  body.replace('"state":"open"', '"state":"open","updated_at":"2026-12-02T15:49:56Z"');
add("labeled, fork PR, with its time", "pull_request", pr("labeled", timed(fork), label));
add(
  "labeled, fork PR, a time no date",
  "pull_request",
  pr("labeled", fork.replace('"state":"open"', '"state":"open","updated_at":"soon"'), label),
);
add("unlabeled, own PR, with its time", "pull_request", pr("unlabeled", timed(own), label));
add("unlabeled, fork PR, with its time", "pull_request", pr("unlabeled", timed(fork), label));
add("unlabeled, no label", "pull_request", pr("unlabeled", timed(fork)));

// label: a repo's label made, renamed, recolored or deleted.
const labelEvent = (action, extra = "") =>
  `{"action":"${action}",${base},"label":{"name":"mp"}${extra}}`;
add("label created", "label", labelEvent("created"));
add("label renamed", "label", labelEvent("edited", ',"changes":{"name":{"from":"old"}}'));
add("label recolored", "label", labelEvent("edited", ',"changes":{"color":{"from":"fff"}}'));
add("label deleted", "label", labelEvent("deleted"));
add(
  "label renamed, old name no string",
  "label",
  labelEvent("edited", ',"changes":{"name":{"from":3}}'),
);
add("synchronize", "pull_request", pr("synchronize", '{"number":3,"head":{"sha":"new"}}'));
add("synchronize without a head", "pull_request", pr("synchronize", '{"number":3}'));
add("edited", "pull_request", pr("edited", own));
add("opened", "pull_request", pr("opened", own));
add("closed", "pull_request", pr("closed", own));
add("a PR without a number", "pull_request", pr("edited", "{}"));
add(
  "a PR numbered as a float",
  "pull_request",
  pr("synchronize", '{"number":3.0,"head":{"sha":"new"}}'),
);
add("a PR numbered negative", "pull_request", pr("edited", '{"number":-3}'));
add("a PR numbered with an exponent", "pull_request", pr("edited", '{"number":3e0}'));
add("a PR numbered as a string", "pull_request", pr("edited", '{"number":"3"}'));
add("a PR numbered past 2^53", "pull_request", pr("edited", '{"number":9007199254740993}'));
add("action no string", "pull_request", `{"action":1,${base},"pull_request":${own}${label}}`);
add(
  "labeled, duplicate action key",
  "pull_request",
  `{"action":"opened","action":"labeled",${base},"pull_request":${fork}${label}}`,
);

// reviews
add("review submitted", "pull_request_review", pr("submitted", own));
add("review thread resolved", "pull_request_review_thread", pr("resolved", own));
add("review without a PR", "pull_request_review", `{"action":"submitted",${base}}`);
add("review comment", "pull_request_review_comment", pr("created", own));
add("issue comment", "issue_comment", `{"action":"created",${base},"issue":{"number":3}}`);

// checks
add("check run", "check_run", `{"action":"completed",${base},"check_run":{"head_sha":"abc"}}`);
add("check run without a sha", "check_run", `{"action":"completed",${base},"check_run":{}}`);
add("status", "status", `{"sha":"def","state":"success",${base}}`);
add("status without a sha", "status", `{"state":"success",${base}}`);
add(
  "check suite requested",
  "check_suite",
  `{"action":"requested",${base},"check_suite":{"head_sha":"abc","pull_requests":[{"number":1}]}}`,
);
add(
  "check suite completed",
  "check_suite",
  `{"action":"completed",${base},"check_suite":{"head_sha":"abc","pull_requests":[{"number":1},{"number":2},{"id":9}]}}`,
);
add(
  "check suite completed, no PR list",
  "check_suite",
  `{"action":"completed",${base},"check_suite":{"head_sha":"abc","pull_requests":{}}}`,
);
add(
  "check suite completed, no sha",
  "check_suite",
  `{"action":"completed",${base},"check_suite":{"pull_requests":[{"number":4}]}}`,
);
add(
  "workflow run",
  "workflow_run",
  `{"action":"requested",${base},"workflow_run":{"head_sha":"w"}}`,
);
add(
  "workflow run without a sha",
  "workflow_run",
  `{"action":"requested",${base},"workflow_run":{}}`,
);

// repository
for (const a of [
  "edited",
  "privatized",
  "publicized",
  "renamed",
  "transferred",
  "deleted",
  "archived",
  "unarchived",
  "created",
]) {
  add(`repository ${a}`, "repository", `{"action":"${a}",${base}}`);
}
add("repository without an action", "repository", `{${base}}`);
for (const e of ["branch_protection_rule", "repository_ruleset"]) {
  add(`${e} created`, e, `{"action":"created",${base}}`);
  add(`${e} bare`, e, "{}");
}

// the rest
add(
  "issues",
  "issues",
  `{"action":"labeled",${base},"issue":{"number":1},"label":{"name":"mergeloop"}}`,
);
add(
  "installation created",
  "installation",
  `{"action":"created","installation":{"id":7,"account":{"login":"o","type":"Organization"}},"repositories":[{"id":42,"full_name":"o/r"}],"sender":{"login":"u"}}`,
);
add(
  "installation deleted",
  "installation",
  `{"action":"deleted","installation":{"id":7},"sender":{"login":"u"}}`,
);
add(
  "installation repositories removed",
  "installation_repositories",
  `{"action":"removed","installation":{"id":7},"repositories_removed":[{"id":42,"full_name":"o/r"}]}`,
);
add("an event no row names", "star", `{"action":"created",${base}}`);
add("no event", null, `{"action":"labeled",${base}}`);
add("no installation", "pull_request", `{"action":"edited",${repo},"pull_request":${own}}`);
add(
  "installation id as a string",
  "pull_request",
  `{"action":"edited","installation":{"id":"7"},${repo},"pull_request":${own}}`,
);
add(
  "a repo name without a slash",
  "pull_request",
  `{"action":"edited",${inst},"repository":{"id":42,"full_name":"o"},"pull_request":${own}}`,
);
add(
  "a repo name with two slashes",
  "pull_request",
  `{"action":"edited",${inst},"repository":{"id":42,"full_name":"o/r/x"},"pull_request":${own}}`,
);
add(
  "a repo name with an empty owner",
  "push",
  `{"ref":"refs/heads/main",${inst},"repository":{"id":42,"full_name":"/r"}}`,
);
add("a top-level list", "push", "[]");
add("a top-level string", "push", '"x"');

add(
  "installation target renamed",
  "installation_target",
  `{"action":"renamed","installation":{"id":7},"account":{"login":"o2"},"changes":{"login":{"from":"o"}},"target_type":"Organization"}`,
);
for (const n of ["0e400", "0e309", "1e-2147483647", "0e-2147483648", "0.0e999"])
  add(`the zero ${n}`, "push", `{"z":${n}}`);

// JSON's grammar: what serde_json takes and refuses.
const grammar = [
  ["an empty body", ""],
  ["whitespace only", "  \n"],
  ["an open object", "{"],
  ["a trailing comma in an object", '{"a":1,}'],
  ["a trailing comma in a list", '{"a":[1,]}'],
  ["a leading zero", '{"a":01}'],
  ["a bare point", '{"a":1.}'],
  ["a leading point", '{"a":.5}'],
  ["a plus sign", '{"a":+1}'],
  ["an exponent without digits", '{"a":1e}'],
  ["minus alone", '{"a":-}'],
  ["every number form", '{"a":[0,-0,1.5,-2.25e+10,3E-2,10e5,123456789012345678901234567890]}'],
  ["a control character in a string", '{"a":"x\u0001y"}'],
  ["a tab in a string", '{"a":"x\ty"}'],
  ["a lone high surrogate", '{"a":"\\ud800"}'],
  ["a lone low surrogate", '{"a":"\\udc00"}'],
  ["a high surrogate then a letter", '{"a":"\\ud800\\u0041"}'],
  ["a surrogate pair", '{"a":"\\ud83d\\ude00"}'],
  ["a bad escape", '{"a":"\\x"}'],
  ["a short unicode escape", '{"a":"\\u12"}'],
  ["every simple escape", '{"a":"\\"\\\\\\/\\b\\f\\n\\r\\t"}'],
  ["single quotes", "{'a':1}"],
  ["a bad literal", '{"a":tru}'],
  ["NaN", '{"a":NaN}'],
  ["trailing text", '{"a":1} x'],
  ["two values", "{} {}"],
  ["a key no string", "{a:1}"],
  ["a missing colon", '{"a" 1}'],
  ["a missing comma", '{"a":1 "b":2}'],
  ["unclosed string", '{"a":"x'],
  ["whitespace everywhere", ' \t\r\n{ "a" : [ 1 , { } , [ ] , null , true , false ] } \n'],
  ["a top-level number", "1"],
  ["a top-level null", "null"],
  ["non-ASCII text", '{"a":"héllo ☃ 😀"}'],
  ["a key __proto__", '{"__proto__":{"id":7},"installation":{"id":7}}'],
  ["a vertical tab as whitespace", "\u000b{}"],
  ["a form feed as whitespace", "\u000c{}"],
  ["a non-breaking space as whitespace", " {}"],
];
for (const [name, body] of grammar) add(name, "push", body);
const nest = (n) => `${"[".repeat(n)}${"]".repeat(n)}`;
const nestObj = (n) => `${'{"a":'.repeat(n - 1)}{}${"}".repeat(n - 1)}`;
for (const n of [126, 127, 128, 200]) {
  add(`lists ${n} deep`, "push", nest(n));
  add(`objects ${n} deep`, "push", nestObj(n));
}
add(`lists 127 deep inside a kept field`, "push", `{"commits":${nest(127)}}`);
add(`lists 128 deep inside a kept field`, "push", `{"commits":${nest(128)}}`);

// Numbers at the edge of f64's range, by serde_json's own arithmetic (no float_roundtrip).
const numbers = [
  "1e308",
  "1.7976931348623157e308",
  "1.7976931348623158e308",
  "1.7976931348623159e308",
  "1.8e308",
  "1e309",
  "-1e309",
  "0.1e310",
  "10e307",
  "100e307",
  `17976931348623157${"0".repeat(292)}`,
  `17976931348623159${"0".repeat(292)}`,
  "9".repeat(309),
  "9".repeat(500),
  `1${"0".repeat(308)}`,
  `1${"0".repeat(309)}`,
  "1e-400",
  "1e-330",
  "4.9e-324",
  "1e-2147483648",
  "1e-99999999999",
  "0e99999999999",
  "1e2147483647",
  "1e2147483648",
  "0.0e2147483648",
  "-0e2147483648",
  "1e+2147483647",
  "18446744073709551615",
  "18446744073709551616",
  "18446744073709551616e290",
  "18446744073709551615.9e293",
  "1844674407370955161.6e290",
  "1844674407370955161.5e290",
  "123456789012345678901234567890e280",
  `0.${"0".repeat(400)}1e400`,
  `0.${"0".repeat(400)}1e700`,
  `1.${"9".repeat(400)}e308`,
  `-${"9".repeat(400)}`,
  "0.00000000000000000000000000000000000000001e350",
];
for (const n of numbers)
  add(
    `the number ${n.length > 40 ? `${n.slice(0, 20)}…${n.slice(-8)}(${n.length})` : n}`,
    "push",
    `{"z":${n}}`,
  );
add(
  "a kept number at the edge",
  "pull_request",
  `{"action":"edited",${base},"pull_request":{"number":1e308}}`,
);
add(
  "a kept number past the edge",
  "pull_request",
  `{"action":"edited",${base},"pull_request":{"number":1e309}}`,
);

// Escapes in what is kept, and in keys.
add(
  "an escaped action",
  "pull_request",
  `{"action":"\\u006cabeled",${base},"pull_request":${fork}${label}}`,
);
add(
  "an escaped key",
  "pull_request",
  `{"\\u0061ction":"labeled",${base},"pull_request":${fork}${label}}`,
);
add(
  "an escaped key, surrogate pair",
  "pull_request",
  `{"action\\ud83d\\ude00":"labeled",${base},"pull_request":${fork}${label}}`,
);
add(
  "a label with a surrogate pair",
  "pull_request",
  `{"action":"labeled",${base},"pull_request":${fork},"label":{"name":"ship \\ud83d\\ude00 it"}}`,
);
add(
  "a label past its cap",
  "pull_request",
  `{"action":"labeled",${base},"pull_request":${fork},"label":{"name":"${"\\u0041".repeat(200)}"}}`,
);
add(
  "a duplicated pull_request, last a string",
  "pull_request",
  `{"action":"edited",${base},"pull_request":{"number":3},"pull_request":"x"}`,
);
add(
  "a duplicated commits, last no list",
  "push",
  `{"ref":"refs/heads/main",${base},"commits":[${commit([C])}],"commits":{}}`,
);
add(
  "a duplicated added in a commit",
  "push",
  push("refs/heads/main", `{"added":[".mergeloop/mergeloop.yml"],"added":[]}`),
);
add(
  "a commit that is no object",
  "push",
  push("refs/heads/main", `1,"x",null,[${JSON.stringify(C)}],${commit([], [C])}`),
);

// Bytes that are no UTF-8, as hex: [ASCII before, hex bytes, ASCII after].
const hexCases = [
  ["a lone continuation byte", '{"a":"x', "80", 'y"}'],
  ["an overlong slash", '{"a":"', "c0af", '"}'],
  ["an encoded surrogate", '{"a":"', "eda080", '"}'],
  ["past U+10FFFF", '{"a":"', "f4908080", '"}'],
  ["a truncated sequence", '{"a":"', "e282", '"}'],
  ["a valid euro sign", '{"a":"', "e282ac", '"}'],
  ["a byte F5", '{"a":"', "f5808080", '"}'],
  ["a byte FF", '{"a":"', "ff", '"}'],
  ["a valid four-byte sequence", '{"a":"', "f09f9880", '"}'],
  ["the smallest three-byte E0", '{"a":"', "e0a080", '"}'],
  ["an overlong E0", '{"a":"', "e09f80", '"}'],
  ["no UTF-8 outside a string", '{"a":1', "80", "}"],
  ["a BOM", "", "efbbbf", "{}"],
  [
    "bad UTF-8 in a kept field",
    '{"ref":"refs/heads/',
    "ff",
    '","installation":{"id":7},"repository":{"id":42,"full_name":"o/r"}}',
  ],
];
for (const [name, before, hex, after] of hexCases) {
  const bodyHex =
    Buffer.from(before, "latin1").toString("hex") +
    hex +
    Buffer.from(after, "latin1").toString("hex");
  cases.push({ name, event: "push", bodyHex });
}

writeFileSync(out, `${JSON.stringify(cases, null, 1)}\n`);
console.log(cases.length, "cases");
