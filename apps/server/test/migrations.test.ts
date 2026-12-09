import { readFileSync } from "node:fs";
import { Migrations } from "@mergeloop/workspace";
import { describe, expect, it } from "vitest";

// The Worker's D1 is migrated by Alchemy from `migrations/`; the stores' schema is
// `@mergeloop/workspace`'s. The files are that schema, statement for statement.
const statements = (file: string) =>
  readFileSync(new URL(`../migrations/${file}`, import.meta.url), "utf8")
    .split("\n")
    .filter((l) => !l.startsWith("--"))
    .join("\n")
    .split(";\n")
    .map((s) => s.trim())
    .filter((s) => s !== "");

describe("the D1 migrations", () => {
  it("0002 drops the probe's table and makes the workspace schema", () => {
    expect(statements("0002_workspace.sql")).toEqual([
      "DROP TABLE workspaces",
      ...Migrations.WORKSPACE_DDL.map((s) => s.trim()),
    ]);
  });

  it("0003 rotates the redeliveries, as the workspace's second migration", () => {
    expect(statements("0003_redelivery_rotation.sql")).toEqual(
      Migrations.REDELIVERY_ROTATION_DDL.map((s) => s.trim()),
    );
    expect(Object.keys(Migrations.migrations)).toEqual(["1_workspace", "2_redelivery_rotation"]);
  });
});
