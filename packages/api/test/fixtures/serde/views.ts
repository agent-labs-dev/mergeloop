// `src/views.rs`: every serde type of `crates/web/src`, as the Rust declares it, with both
// `Serialize` and `Deserialize` so a fixture can go through it and back. Only what does not compile
// outside the web crate changes: ts-rs's attributes go, `crate::` paths are flattened, and
// `SecretString` is a `String`. And `coreTypes`: the definitions of the core types those hold.
//
// Each type's text is its items' own, normalised: no comment, no blank line, each line trimmed, no
// line number. So `shapes.test.ts` fails when a type changes, and only then: a comment or a blank
// line added around one changes nothing it reads. Write the file with `node views.ts > src/views.rs`.
import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const CRATES = fileURLToPath(new URL("../../../../../crates/", import.meta.url));

/** A file's lines, each attribute that spans lines joined into one. */
export const logicalLines = (text: string): ReadonlyArray<string> => {
  const out: Array<string> = [];
  let open: string | undefined;
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (open !== undefined) {
      open += ` ${line}`;
      if (line.endsWith("]")) {
        out.push(open.replace(/\(\s+/g, "(").replace(/,\s*\)/g, ")"));
        open = undefined;
      }
      continue;
    }
    if (line.startsWith("#[") && !line.endsWith("]")) {
      open = line;
      continue;
    }
    out.push(line);
  }
  return out;
};

/** An item's lines from `start` (its first attribute): to its closing brace, or its `;`. */
const itemAt = (lines: ReadonlyArray<string>, start: number): { readonly end: number } => {
  let k = start;
  while (!/^(pub(\(crate\))? )?(struct|enum|impl)\b/.test(lines[k] as string)) k++;
  let depth = 0;
  let started = false;
  for (;;) {
    const l = lines[k] as string;
    depth += (l.match(/\{/g) ?? []).length - (l.match(/\}/g) ?? []).length;
    started ||= l.includes("{");
    if ((started && depth <= 0) || (!started && l.endsWith(";"))) return { end: k };
    k++;
  }
};

/** The lines that say what an item is: no comment, no blank line, no ts-rs attribute. */
const meaningful = (l: string) =>
  l !== "" && !l.startsWith("//") && !l.startsWith("#[ts(") && !l.startsWith("#[cfg_attr");

/** The serde types of `crates/web/src`, as `views.rs` declares them, and their names. */
const webTypes = (): {
  readonly items: ReadonlyArray<string>;
  readonly names: ReadonlyArray<string>;
} => {
  const items: Array<string> = [];
  const names: Array<string> = [];
  const dir = `${CRATES}web/src/`;
  for (const file of readdirSync(dir)
    .filter((f) => f.endsWith(".rs"))
    .sort()) {
    const lines = logicalLines(readFileSync(`${dir}${file}`, "utf8"));
    let i = 0;
    while (i < lines.length) {
      const line = lines[i] as string;
      if (!(line.startsWith("#[derive(") && /\b(Serialize|Deserialize)\b/.test(line))) {
        i++;
        continue;
      }
      const { end } = itemAt(lines, i);
      const item: Array<string> = [`// ${file}`];
      for (let l of lines.slice(i, end + 1).filter(meaningful)) {
        if (l.startsWith("#[derive(")) {
          const ds = l
            .slice("#[derive(".length, -2)
            .split(",")
            .map((d) => d.trim())
            .filter((d) => d !== "" && d !== "TS");
          for (const d of ["Serialize", "Deserialize"]) if (!ds.includes(d)) ds.push(d);
          l = `#[derive(${ds.join(", ")})]`;
        }
        item.push(
          l
            .replace(/crate::\w+::/g, "")
            .replace("crate::PricingView", "PricingView")
            .replace("mergepatrol_core::", "")
            .replace("SecretString", "String")
            .replace(/^pub\(crate\) /, "pub ")
            .replace(/^(struct|enum) /, "pub $1 "),
        );
      }
      const name = lines
        .slice(i, end + 1)
        .map((l) => /(?:struct|enum) (\w+)/.exec(l)?.[1])
        .find((n) => n !== undefined) as string;
      names.push(name);
      items.push(item.join("\n"));
      i = end + 1;
    }
  }
  return { items, names };
};

/** The core types the web's views hold, and the conversions their serde goes through. */
const CORE: ReadonlyArray<RegExp> = [
  /^pub enum Provider\b/,
  /^pub enum Bar\b/,
  /^enum BarText\b/,
  /^impl TryFrom<BarText> for Bar\b/,
  /^impl From<Bar> for BarText\b/,
  /^pub enum Depth\b/,
  /^pub enum Outcome\b/,
  /^pub enum Verdict\b/,
];

/**
 * The definitions of the core types, from `crates/core/src`, normalised as the web's are: what
 * the fixture program compiles against, as far as a fixture can see.
 */
export const coreTypes = (): string => {
  const out: Array<string> = [];
  for (const file of ["lib.rs", "review.rs"]) {
    const lines = logicalLines(readFileSync(`${CRATES}core/src/${file}`, "utf8"));
    lines.forEach((line, k) => {
      if (!CORE.some((re) => re.test(line))) return;
      let start = k;
      while (start > 0 && (lines[start - 1] as string).startsWith("#[")) start--;
      while (start > 0 && (lines[start - 1] as string).startsWith("//")) start--;
      const { end } = itemAt(lines, k);
      out.push(
        lines
          .slice(start, end + 1)
          .filter(meaningful)
          .join("\n"),
      );
    });
  }
  return `${out.join("\n\n")}\n`;
};

export const generate = (): string => {
  const { items, names } = webTypes();
  const out = [
    "// Generated by views.ts from crates/web/src: do not edit.",
    "#![allow(dead_code, clippy::all)]",
    "use mergepatrol_core::{Bar, Depth, Outcome, Provider, Verdict};",
    "use serde::{Deserialize, Serialize};",
    "",
    ...items.flatMap((item) => [item, ""]),
    "/// Each type by name, as `Vec<T>` and `Option<T>`, and as a query or a form: its fixture's way",
    "/// through serde.",
    "pub fn roundtrip(ty: &str, json: &str) -> Result<String, String> {",
    "    match ty {",
  ];
  for (const n of names) {
    for (const t of [n, `Vec<${n}>`, `Option<${n}>`]) {
      out.push(`        "${t}" => crate::through::<${t}>(json),`);
    }
    out.push(`        "query:${n}" | "form:${n}" => crate::urlencoded::<${n}>(json),`);
  }
  out.push(
    '        "Value" => crate::through::<serde_json::Value>(json),',
    '        other => Err(format!("no type {other}")),',
    "    }",
    "}",
    "",
  );
  return out.join("\n");
};

/** How many items of `crates/web/src` derive serde, attributes on many lines too. */
export const derivedCount = (): number =>
  readdirSync(`${CRATES}web/src/`)
    .filter((f) => f.endsWith(".rs"))
    .flatMap((f) => logicalLines(readFileSync(`${CRATES}web/src/${f}`, "utf8")))
    .filter((l) => l.startsWith("#[derive(") && /\b(Serialize|Deserialize)\b/.test(l)).length;

export const typeNames = (): ReadonlyArray<string> => webTypes().names;

if (import.meta.url === `file://${process.argv[1]}`) process.stdout.write(generate());
