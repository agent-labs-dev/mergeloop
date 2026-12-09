import { readdirSync, readFileSync } from "node:fs";
import { Migrations } from "@mergeloop/workspace";
import { describe, expect, it } from "vitest";

// The schema has one source, `@mergeloop/workspace`'s migrations. On D1 only the files in
// `migrations/` run, which `scripts/migrations.mts` writes from it; the package's `migrate` is
// for tests. So each file is its migration, statement for statement, and none is missing.
const DIR = new URL("../migrations/", import.meta.url);

const statements = (file: string) =>
  readFileSync(new URL(file, DIR), "utf8")
    .split("\n")
    .filter((l) => !l.startsWith("--"))
    .join("\n")
    .split(";\n")
    .map((s) => s.trim())
    .filter((s) => s !== "");

/** The file a package migration `<id>_<name>` is written to, after the first PR's `0001`. */
const fileOf = (key: string) => {
  const [id, ...rest] = key.split("_");
  return `${String(Number(id) + 1).padStart(4, "0")}_${rest.join("_")}.sql`;
};

/** What a file runs before its migration: the first drops the probe's table, which held nothing. */
const BEFORE: Readonly<Record<string, ReadonlyArray<string>>> = {
  "1_workspace": ["DROP TABLE workspaces"],
};

describe("the D1 migrations", () => {
  it("are the package's, one file each, and nothing else but the first PR's probe table", () => {
    const files = readdirSync(DIR)
      .filter((f) => f.endsWith(".sql"))
      .sort();
    expect(files).toEqual([
      "0001_workspaces.sql",
      ...Object.keys(Migrations.migrations).map(fileOf),
    ]);
  });

  it.each(Object.entries(Migrations.migrations))(
    "%s is its file, statement for statement",
    (key, ddl) => {
      expect(statements(fileOf(key))).toEqual([
        ...(BEFORE[key] ?? []),
        ...ddl.map((s) => s.trim()),
      ]);
    },
  );

  it("say, in the first that drops a table, that the table held nothing", () => {
    expect(readFileSync(new URL("0002_workspace.sql", DIR), "utf8")).toContain("It holds nothing");
  });
});
