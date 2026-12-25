// Writes the Worker's D1 migrations from `@mergeloop/workspace`'s, one file a migration:
// `<id + 1>_<name>.sql`, after the first PR's `0001_workspaces.sql`.
//
// The schema has one source: `Migrations.migrations` of `@mergeloop/workspace`. On D1 only these
// files run, applied by the deploy (Alchemy's own migrations table tracks them); the package's
// `migrate`, with its own `migrations` table, is for tests and for nothing deployed. Running both
// against one database fails the second. `test/migrations.test.ts` holds each file to its
// migration, statement for statement.
//
//   node --experimental-strip-types apps/server/scripts/migrations.mts
import { writeFileSync } from "node:fs";
import { migrations } from "../../../packages/workspace/src/Migrations.ts";

/** What a file says before its migration's statements, by migration. */
export const PREAMBLE: Readonly<Record<string, string>> = {
  "1_workspace": [
    "-- The probe's table of the first PR, whose columns the workspace's `workspaces` does not share.",
    "-- It holds nothing: only spike stages ever ran `0001`, and they are destroyed.",
    "DROP TABLE workspaces;",
    "",
  ].join("\n"),
};

const HEADER =
  "-- Written by scripts/migrations.mts from @mergeloop/workspace's migration of this name: edit\n" +
  "-- that, and write this again. On D1 only these files run; the package's `migrate` is for tests.\n";

for (const [key, statements] of Object.entries(migrations)) {
  const [id, ...rest] = key.split("_");
  const file = `${String(Number(id) + 1).padStart(4, "0")}_${rest.join("_")}.sql`;
  const body = statements.map((s) => `${s};\n`).join("\n");
  writeFileSync(
    new URL(`../migrations/${file}`, import.meta.url),
    `${HEADER}${PREAMBLE[key] ?? ""}\n${body}`,
  );
}
