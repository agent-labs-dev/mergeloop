// `crates/web/src/changelog.rs`' tests, over `content/changelog/` and the bundle written from it.
import { readdirSync, readFileSync, statSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import entries from "../src/changelog.json" with { type: "json" };
import { type Bundled, bundle, type Entry, order, parse, stems } from "../src/changelog.ts";
import { latest } from "../src/changelogRoute.ts";

const folder = new URL("../../../content/changelog/", import.meta.url);
const files = stems(readdirSync(folder)).map(
  (s) => [s, readFileSync(new URL(`${s}.md`, folder), "utf8")] as const,
);
const parsed = (stem: string, source: string): Entry => {
  const e = parse(stem, source);
  if (typeof e === "string") throw new Error(`${stem}: ${e}`);
  return e;
};

describe("crates/web/src/changelog.rs", () => {
  it("every_entry_parses", () => {
    expect(files.length).toBeGreaterThan(0);
    for (const [stem, source] of files) {
      expect(parse(stem, source), `content/changelog/${stem}.md`).toHaveProperty("slug");
    }
  });

  it("slugs_are_unique", () => {
    const slugs = files.map(([s, src]) => parsed(s, src).slug);
    expect(new Set(slugs).size).toBe(slugs.length);
  });

  // Every picture an entry names, in its header or its body, is in `ui/public`.
  it("every_picture_exists", () => {
    const pub = fileURLToPath(new URL("../../../ui/public", import.meta.url));
    for (const [stem, source] of files) {
      const e = parsed(stem, source);
      const inline = e.body
        .split("](/changelog/")
        .slice(1)
        .map((rest) => `/changelog/${rest.split(")")[0]}`);
      for (const src of [...(e.image === null ? [] : [e.image]), ...inline]) {
        expect(
          statSync(`${pub}${src}`, { throwIfNoEntry: false })?.isFile(),
          `${e.slug}: ${src}`,
        ).toBe(true);
      }
    }
  });

  it("parses_header_and_rejects_malformed", () => {
    const ok = "---\ntitle: A: B\nkind: fixed\npr: 7\n---\nBody\n";
    const e = parsed("2026-10-30-a-b", ok);
    expect([e.slug, e.date, e.title, e.kind, e.pr, e.image, e.body]).toEqual([
      "a-b",
      "2026-10-30",
      "A: B",
      "fixed",
      7,
      null,
      "Body\n",
    ]);
    for (const [stem, bad] of [
      ["a-b", ok],
      ["2026-10-30-A_b", ok],
      ["2026-10-30-", ok],
      ["2026-10-30-a", "title: T\n"],
      ["2026-10-30-a", "---\nkind: new\n---\n"],
      ["2026-10-30-a", "---\ntitle: T\n---\n"],
      ["2026-10-30-a", "---\ntitle: T\nkind: shiny\n---\n"],
      ["2026-10-30-a", "---\ntitle: T\nkind: new\npr: #7\n---\n"],
      ["2026-10-30-a", "---\ntitle: T\nkind: new\nimage: /x.png\n---\n"],
      ["2026-10-30-a", "---\ntitle: T\nkind: new\ndate: 2026-10-30\n---\n"],
    ] as const) {
      expect(typeof parse(stem, bad), `${stem} ${JSON.stringify(bad)}`).toBe("string");
    }
  });

  // The Rust's renders the index and checks its days; ours has no index page, so this holds the
  // order it renders in: the newer day first, and within it the fix after the feature.
  it("fixes_fold_into_one_list_a_day", () => {
    const e = (stem: string, kind: string) =>
      parsed(stem, `---\ntitle: ${stem}\nkind: ${kind}\n---\nBody\n`);
    const shown = order([
      e("2026-10-29-older", "improved"),
      e("2026-10-30-bug", "fixed"),
      e("2026-10-30-feature", "new"),
      e("2026-10-30-better", "improved"),
    ]).map((x) => x.slug);
    expect(shown).toEqual(["feature", "better", "bug", "older"]);
  });
});

describe("the parse's rules, each refusing with its own reason", () => {
  const H = "---\ntitle: T\nkind: new\n";
  it.each([
    ["2026-10-30_a", `${H}---\n`, 'file name "2026-10-30_a" must be YYYY-MM-DD-<slug>'],
    ["2026-1x-30-a", `${H}---\n`, 'file name "2026-1x-30-a" must be YYYY-MM-DD-<slug>'],
    ["2026-10-30-a", "title: T\n", "must start with a --- header"],
    ["2026-10-30-a", H, "the --- header is not closed"],
    ["2026-10-30-a", `${H}nonsense\n---\n`, 'header line "nonsense" is not `key: value`'],
    ["2026-10-30-a", "---\ntitle:  \nkind: new\n---\n", 'header key "title" is empty'],
    ["2026-10-30-a", `${H}pr: 1e3\n---\n`, 'pr "1e3" is not a number'],
    ["2026-10-30-a", `${H}pr: 4294967296\n---\n`, 'pr "4294967296" is not a number'],
  ])("%s %j: %s", (stem, source, why) => {
    expect(parse(stem, source)).toBe(why);
  });

  it("takes a pr as the Rust's u32 does: a plus sign, leading zeros, its largest", () => {
    const pr = (v: string) => parsed("2026-10-30-a", `${H}pr: ${v}\n---\n`).pr;
    expect([pr("+7"), pr("007"), pr("4294967295")]).toEqual([7, 7, 4294967295]);
  });

  it("names the first file that does not parse, and bundles none", () => {
    const ok = `${H}---\n`;
    expect(
      bundle([
        ["2026-10-30-a", ok],
        ["2026-10-30-B", ok],
        ["2026-10-30-c", "x"],
      ]),
    ).toEqual({
      stem: "2026-10-30-B",
      why: 'slug "B" must be lowercase letters, digits and hyphens',
    });
  });
});

describe("the bundle the Worker carries", () => {
  it("is the folder's every entry, in order: run `pnpm --filter @mergeloop/handlers changelog` after adding one", () => {
    expect(entries).toEqual(bundle(files));
  });

  it("takes a folder's entries only: no README, picture, dotfile or name without .md", () => {
    expect(stems(["README.md", "2026-10-30-a.md", "a.png", ".DS_Store", "notes", "b.md"])).toEqual([
      "2026-10-30-a",
      "b",
    ]);
  });

  it("orders a day's entries of one kind by slug", () => {
    const e = (slug: string): Bundled => ({ slug, title: slug, date: "2026-10-30", kind: "new" });
    expect(order([e("b"), e("a-b"), e("a")]).map((x) => x.slug)).toEqual(["a", "a-b", "b"]);
  });

  it("answers the newest 20, each as a slug, a title and a kind", () => {
    const shown = latest(entries as ReadonlyArray<Bundled>);
    expect(shown).toEqual(
      entries.slice(0, 20).map(({ slug, title, kind }) => ({ slug, title, kind })),
    );
    expect(shown).toHaveLength(20);
  });
});
